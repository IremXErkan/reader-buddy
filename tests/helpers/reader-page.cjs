'use strict';
// Page helpers of the real reader tests (tests/reader.test.cjs): opening books and panels, reading what is shown,
// the speech driver and the account/device helpers. Functions passed to page.evaluate run in the page.

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

async function openPdf(page, base, id = 'book_test_typography', number = 2) {
    await page.goto(`${base}/book/${id}?page=${number}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(number => {
        const section = document.querySelector('.pdf-page');
        return section?.dataset.pageIndex === String(number) &&
            section.querySelector('.pdf-page-text')?.textContent.includes(`page ${number}.`) &&
            !document.getElementById('page-jump-input').disabled;
    }, { timeout: 20000 }, number);
}

async function openSidebar(page, name) {
    // A closing panel still covers the toolbar until its transition finishes.
    await page.waitForFunction(id => {
        const panel = document.getElementById(id);
        return panel.getAttribute('aria-hidden') === 'true' &&
            getComputedStyle(panel).visibility === 'hidden';
    }, { timeout: 5000 }, `${name}-sidebar`);
    await page.click(`#${name}-toggle`);
    await page.waitForFunction(id => {
        const panel = document.getElementById(id);
        const bounds = panel.getBoundingClientRect();
        return panel.getAttribute('aria-hidden') === 'false' &&
            bounds.left >= 0 && bounds.right <= innerWidth;
    }, { timeout: 5000 }, `${name}-sidebar`);
}

function visibleTypography() {
    const spans = Array.from(document.querySelectorAll('.pdf-page-text .pdf-text-block span'));
    const find = text => {
        const span = spans.find(element => element.textContent.includes(text));
        if (!span) throw new Error('Missing rendered text: ' + text);
        const style = getComputedStyle(span);
        return { family: style.fontFamily, style: style.fontStyle,
            weight: Number(style.fontWeight), size: parseFloat(style.fontSize), color: style.color };
    };
    return { regular: find('He whispered'), italic: find('remember me'),
        following: find('then fell silent'), bold: find('deliberately bold'),
        mono: find('voice in monospace'), sans: find('sans-serif italic'),
        larger: find('larger heading'), smaller: find('smaller footnote') };
}

async function waitForPages(page) {
    await page.waitForFunction(() => {
        const input = document.getElementById('page-jump-input');
        return input && !input.disabled && Number(input.max) > 1 &&
            getComputedStyle(document.getElementById('loading-overlay')).display === 'none';
    }, { timeout: 30000 });
    return page.$eval('#page-jump-input', input => Number(input.max));
}

// The page number opens the jump; on a phone-wide screen it toggles the book bar, whose # opens it.
async function openPageJump(page) {
    await page.click('#paged-indicator');
    if (!await page.$eval('#page-jump-modal', modal => modal.open)) {
        if (!await page.$eval('#reader-nav', nav => nav.classList.contains('open'))) await page.click('#paged-indicator');
        // The bar fades in: clickable once it is visible.
        await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
        await page.click('#open-page-jump');
    }
    await page.waitForFunction(() => document.getElementById('page-jump-modal').open);
}

async function jumpTo(page, number) {
    await openPageJump(page);
    await page.waitForFunction(() => !document.querySelector('#page-jump-modal .modal-card')
        .getAnimations().some(animation => animation.playState === 'running'));
    await page.$eval('#page-jump-input', (input, value) => { input.value = String(value); }, number);
    await page.click('#page-jump-submit');
    await page.waitForFunction(number => !document.getElementById('page-jump-modal').open &&
        Number(new URLSearchParams(location.search).get('page')) === number &&
        !document.getElementById('page-jump-input').disabled, { timeout: 20000 }, number);
}

function visiblePassage() {
    const bounds = document.getElementById('book-viewport').getBoundingClientRect();
    for (const paragraph of document.querySelectorAll('#book-content p[id]')) {
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        if (Array.from(range.getClientRects()).some(rect => rect.right > bounds.left + 5 &&
            rect.left < bounds.right - 5 && rect.bottom > bounds.top && rect.top < bounds.bottom)) {
            return { chapter: paragraph.id.split('-')[0], index: Number(paragraph.id.split('-')[1]) };
        }
    }
    throw new Error('No source passage is visible on the current page');
}

// Edge Read Aloud marks the spoken word with an msreadoutspan and normalizes the text
// again when the mark moves on. Replace any previous mark in the same task, as Edge does.
function speakWord({ selector, word = 0, scroll = false } = {}) {
    document.querySelectorAll('msreadoutspan').forEach(span => {
        const parent = span.parentNode;
        span.replaceWith(...span.childNodes);
        parent.normalize();
    });
    if (!selector) return null;
    const walker = document.createTreeWalker(document.querySelector(selector), NodeFilter.SHOW_TEXT);
    let count = 0;
    for (let node; (node = walker.nextNode());) {
        if (node.parentElement.closest('style, script, [data-reader-ui]')) continue;
        for (const match of node.textContent.matchAll(/\S+/g)) {
            if (count++ < word) continue;
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const span = document.createElement('msreadoutspan');
            span.className = 'msreadout-word-highlight';
            range.surroundContents(span);
            if (scroll) span.scrollIntoView({ block: 'center' });
            return span.textContent;
        }
    }
    throw new Error('No word to mark in ' + selector);
}

// Whether the selection is the first word of the first fully visible book line
// (from the reading line in scroll mode, where the reader places jump targets).
function selectionStartsView() {
    const selection = getSelection();
    if (!selection.rangeCount || selection.isCollapsed) return { selected: '' };
    const viewport = document.getElementById('book-viewport').getBoundingClientRect();
    const paged = document.getElementById('reader-view').classList.contains('paged-mode');
    const top = paged ? viewport.top : 80;
    const bottom = paged ? viewport.bottom : innerHeight;
    const shown = rect => rect.width > 0 && rect.left >= viewport.left - 1 && rect.right <= viewport.right + 1 &&
        rect.top >= top - 1 && rect.bottom <= bottom + 1;
    const selected = selection.getRangeAt(0).getBoundingClientRect();
    const range = document.createRange();
    const walker = document.createTreeWalker(document.getElementById('book-content'), NodeFilter.SHOW_TEXT);
    let first = null;
    for (let node; (node = walker.nextNode());) {
        if (node.parentElement.closest('style, script, [data-reader-ui]')) continue;
        for (const match of node.textContent.matchAll(/\S+/g)) {
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const rect = range.getBoundingClientRect();
            if (shown(rect) && (!first || rect.top < first.top - 1 || (Math.abs(rect.top - first.top) <= 1 && rect.left < first.left))) first = rect;
        }
    }
    return { selected: selection.toString(), inView: shown(selected),
        first: !!first && Math.abs(first.top - selected.top) <= 1 && Math.abs(first.left - selected.left) <= 1 };
}

// The first word on the current and on the next paged page, and the selected word, each
// as its block's id and its word index there (counted as speakWord counts).
function pagedWords() {
    const viewport = document.getElementById('book-viewport');
    const bounds = viewport.getBoundingClientRect();
    const page = Math.round(viewport.scrollLeft / viewport.clientWidth);
    const identity = (node, offset) => {
        const block = node.parentElement.closest('[id]');
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        let count = 0;
        for (let text; (text = walker.nextNode());) {
            if (text.parentElement.closest('style, script, [data-reader-ui]')) continue;
            for (const match of text.textContent.matchAll(/\S+/g)) {
                if (text === node && match.index + match[0].length > offset) return { id: block.id, word: count, text: match[0] };
                count++;
            }
        }
        return null;
    };
    const range = document.createRange();
    const walker = document.createTreeWalker(document.getElementById('book-content'), NodeFilter.SHOW_TEXT);
    let first = null;
    let next = null;
    for (let node; !next && (node = walker.nextNode());) {
        if (node.parentElement.closest('style, script, [data-reader-ui]')) continue;
        for (const match of node.textContent.matchAll(/\S+/g)) {
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const rect = range.getBoundingClientRect();
            if (!rect.width) continue;
            const column = Math.floor((rect.left - bounds.left + viewport.scrollLeft) / viewport.clientWidth);
            if (!first && column === page && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1) first = identity(node, match.index);
            if (column === page + 1) {
                next = identity(node, match.index);
                break;
            }
        }
    }
    const selection = getSelection();
    const selected = selection.rangeCount && !selection.isCollapsed
        ? identity(selection.getRangeAt(0).startContainer, selection.getRangeAt(0).startOffset) : null;
    return { page, first, next, selected };
}

// Whether a pagedWords word is fully inside the paged viewport.
function pagedWordShown({ id, word }) {
    const bounds = document.getElementById('book-viewport').getBoundingClientRect();
    const walker = document.createTreeWalker(document.getElementById(id), NodeFilter.SHOW_TEXT);
    let count = 0;
    for (let node; (node = walker.nextNode());) {
        if (node.parentElement.closest('style, script, [data-reader-ui]')) continue;
        for (const match of node.textContent.matchAll(/\S+/g)) {
            if (count++ < word) continue;
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const rect = range.getBoundingClientRect();
            return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
                rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
        }
    }
    return false;
}

// Only replace the browser's speech service; the reader still creates native utterances,
// chooses source ranges, follows them and persists positions through its normal UI.
function installReaderSpeechDriver() {
    const original = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
    const driver = {
        records: [], current: -1, speaking: false, paused: false,
        getVoices: () => [],
        speak(utterance) {
            const record = { utterance, boundary: utterance.onboundary, end: utterance.onend, error: utterance.onerror };
            this.records.push(record);
            this.current = this.records.length - 1;
            this.speaking = true;
            this.paused = false;
            queueMicrotask(() => {
                if (this.records[this.current] === record && this.speaking)
                    utterance.dispatchEvent(new SpeechSynthesisEvent('start', { utterance }));
            });
        },
        cancel() { this.speaking = false; this.paused = false; },
        pause() { this.paused = true; },
        resume() { this.paused = false; },
        addEventListener() {},
        removeEventListener() {},
        emit(type, charIndex = 0, index = this.current, late = false) {
            const record = this.records[index];
            if (!record) throw new Error('No utterance for speech event');
            const event = type === 'error'
                ? new SpeechSynthesisErrorEvent('error', { utterance: record.utterance, error: 'canceled' })
                : new SpeechSynthesisEvent(type, { utterance: record.utterance, charIndex, name: 'word' });
            if (!late && type !== 'boundary') this.speaking = false;
            if (late) record[type]?.call(record.utterance, event);
            else record.utterance.dispatchEvent(event);
        },
        restore() {
            if (original) Object.defineProperty(window, 'speechSynthesis', original);
            else delete window.speechSynthesis;
            delete window.readerSpeechDriver;
        }
    };
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: driver });
    window.readerSpeechDriver = driver;
}

function readerSpokenWord() {
    const range = Array.from(CSS.highlights.get('reader-tts-word') || [])[0];
    if (!range?.startContainer.isConnected) return null;
    const block = range.startContainer.parentElement.closest('[id]');
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let word = 0;
    for (let node; (node = walker.nextNode());) {
        if (node.parentElement.closest('style, script, [data-reader-ui]')) continue;
        for (const match of node.textContent.matchAll(/\S+/g)) {
            if (node === range.startContainer && match.index + match[0].length > range.startOffset) {
                const rect = range.getBoundingClientRect();
                const bounds = document.getElementById('book-viewport').getBoundingClientRect();
                const paged = document.getElementById('reader-view').classList.contains('paged-mode');
                return { id: block.id, word, text: range.toString(),
                    section: Number(range.startContainer.parentElement.closest('#book-content > section').dataset.index),
                    shown: rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
                        rect.top >= (paged ? bounds.top : 12) - 1 && rect.bottom <= (paged ? bounds.bottom : innerHeight) + 1 };
            }
            word++;
        }
    }
    throw new Error('The spoken range is not a source word');
}

function rememberReaderSpeechDom() {
    const range = Array.from(CSS.highlights.get('reader-tts-word') || [])[0];
    const section = range.startContainer.parentElement.closest('#book-content > section');
    const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node; (node = walker.nextNode());) nodes.push({ node, text: node.textContent });
    window.readerSpeechDom = { section, nodes, utterance: window.readerSpeechDriver.current };
}

function readerSpeechDomIntact() {
    const saved = window.readerSpeechDom;
    const walker = document.createTreeWalker(saved.section, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node; (node = walker.nextNode());) nodes.push(node);
    return saved.section.isConnected && nodes.length === saved.nodes.length &&
        saved.nodes.every((entry, index) => entry.node === nodes[index] && entry.node.textContent === entry.text) &&
        window.readerSpeechDriver.current === saved.utterance && window.readerSpeechDriver.speaking;
}

function readReaderSettings(page) {
    return page.evaluate(() => {
        const part = document.cookie.split(';').map(s => s.trim()).find(s => s.startsWith('reader_settings='));
        return part ? decodeURIComponent(part.slice('reader_settings='.length)) : null;
    });
}

function writeReaderSettings(page, raw) {
    return page.evaluate(value => {
        if (value === null || value === undefined) {
            document.cookie = 'reader_settings=; Path=/; Max-Age=0; SameSite=Lax';
        } else {
            const text = typeof value === 'string' ? value : JSON.stringify(value);
            document.cookie = 'reader_settings=' + encodeURIComponent(text) + '; Path=/; Max-Age=31536000; SameSite=Lax';
        }
    }, raw);
}

async function patchReaderSettings(page, patch) {
    const raw = await readReaderSettings(page);
    const current = raw ? JSON.parse(raw) : {};
    await writeReaderSettings(page, { ...current, ...patch });
}

async function withReaderSpeech(page, base, run) {
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    const settings = await readReaderSettings(page);
    const viewport = page.viewport();
    let script;
    try {
        script = await page.evaluateOnNewDocument(installReaderSpeechDriver);
        await run();
    } finally {
        try {
            await page.evaluate(() => {
                document.getElementById('tts-close')?.click();
                window.readerSpeechDriver?.restore();
                delete window.readerSpeechDom;
            });
        } finally {
            try {
                if (script) await page.removeScriptToEvaluateOnNewDocument(script.identifier);
            } finally {
                try {
                    await writeReaderSettings(page, settings);
                } finally {
                    await page.setViewport(viewport);
                }
            }
        }
    }
}

async function setSpeechReadingMode(page, readingMode) {
    await patchReaderSettings(page, { readingMode });
}

// The orange button starts app speech; its state is idle, playing or paused.
async function openReaderSpeech(page) {
    await page.click('#tts-toggle');
    await page.waitForFunction(() => document.getElementById('tts-toggle').dataset.state === 'playing' &&
        window.readerSpeechDriver.speaking && CSS.highlights.get('reader-tts-word')?.size);
}

const speechState = page => page.$eval('#tts-toggle', button => button.dataset.state);

// The finish button lives in the settings panel that opens above the orange button.
async function closeReaderSpeech(page) {
    await page.hover('#tts-toggle');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('tts-player')).visibility === 'visible');
    await page.click('#tts-close');
}

async function turnSpeechPage(page) {
    const before = Number(new URL(page.url()).searchParams.get('page'));
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(before => Number(new URL(location.href).searchParams.get('page')) === before + 1, {}, before);
    await delay(250);
}

// Supply real word/end events, not elapsed-time guesses. Stop at the requested source
// range so the assertions observe what the reader actually reveals, not driver state.
async function advanceReaderSpeech(page, target) {
    for (let attempt = 0; attempt < 250; attempt++) {
        const reached = await page.evaluate(target => {
            const driver = window.readerSpeechDriver;
            const record = driver.records[driver.current];
            if (!record || !driver.speaking) throw new Error('Speech stopped before reaching the source target');
            const matches = Array.from(record.utterance.text.matchAll(/\S+/g));
            nextBoundary: for (const match of matches) {
                driver.emit('boundary', match.index);
                const range = Array.from(CSS.highlights.get('reader-tts-word') || [])[0];
                if (!range) continue;
                const section = range.startContainer.parentElement.closest('#book-content > section');
                if (target.section !== undefined && Number(section.dataset.index) === target.section) return true;
                const block = range.startContainer.parentElement.closest('[id]');
                if (block.id !== target.id) continue;
                const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
                let word = 0;
                for (let node; (node = walker.nextNode());) {
                    if (node.parentElement.closest('style, script, [data-reader-ui]')) continue;
                    for (const source of node.textContent.matchAll(/\S+/g)) {
                        if (node === range.startContainer && source.index + source[0].length > range.startOffset) {
                            if (word === target.word) return true;
                            continue nextBoundary;
                        }
                        word++;
                    }
                }
            }
            return false;
        }, target);
        if (reached) return;
        const previous = await page.evaluate(() => {
            const driver = window.readerSpeechDriver;
            const previous = driver.current;
            driver.emit('end');
            return previous;
        });
        await page.waitForFunction(previous => window.readerSpeechDriver.current > previous, { timeout: 10000 }, previous);
    }
    assert.fail('Speech did not reach source target: ' + JSON.stringify(target));
}

async function visibleIllustration(page, name, rgb) {
    await page.waitForFunction(({ name, rgb }) => {
        const image = document.querySelector(`img[alt="${name} illustration"]`);
        if (!image?.complete || !image.naturalWidth) return false;
        const box = image.getBoundingClientRect();
        const viewport = document.getElementById('book-viewport').getBoundingClientRect();
        if (!(box.width > 0 && box.height > 0 && box.left < viewport.right && box.right > viewport.left &&
            box.top < viewport.bottom && box.bottom > viewport.top)) return false;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 128, 128, 1, 1, 0, 0, 1, 1);
        const pixel = ctx.getImageData(0, 0, 1, 1).data;
        return rgb.every((channel, index) => pixel[index] === channel) && pixel[3] === 255;
    }, { timeout: 20000 }, { name, rgb });
    const pixel = await page.$eval(`img[alt="${name} illustration"]`, image => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 128, 128, 1, 1, 0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    });
    assert.deepEqual(pixel, [...rgb, 255], 'The visible illustration must contain real source pixels, not a dimension placeholder');
}

function nativeGraphicsPixels() {
    const section = document.querySelector('.pdf-page');
    const images = Array.from(section?.querySelectorAll('.pdf-page-text img') || []);
    if (!images.length || images.some(image => !image.complete || !image.naturalWidth)) return null;
    const palette = [[232, 32, 32], [32, 64, 232], [32, 200, 64]];
    const figures = images.map(image => {
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const colors = palette.map(() => ({ count: 0, x: 0, y: 0 }));
        for (let offset = 0; offset < pixels.length; offset += 4) {
            const color = palette.findIndex(rgb => rgb.every((channel, index) =>
                Math.abs(channel - pixels[offset + index]) <= 3) && pixels[offset + 3] === 255);
            if (color < 0) continue;
            colors[color].count++;
            colors[color].x += (offset / 4) % canvas.width;
            colors[color].y += Math.floor(offset / 4 / canvas.width);
        }
        for (const color of colors) {
            color.x /= color.count || 1;
            color.y /= color.count || 1;
        }
        const box = image.getBoundingClientRect();
        const viewport = document.getElementById('book-viewport').getBoundingClientRect();
        return { colors, top: box.top, bottom: box.bottom, width: box.width, height: box.height,
            visible: box.width > 0 && box.height > 0 && box.left < viewport.right && box.right > viewport.left &&
                box.top < viewport.bottom && box.bottom > viewport.top };
    });
    if (!figures.some(figure => figure.visible && figure.colors[0].count > 20 && figure.colors[1].count > 20)) return null;
    const paragraphs = Array.from(section.querySelectorAll('.pdf-text-block'));
    const above = paragraphs.find(element => element.textContent.includes('Prose above'));
    const below = paragraphs.find(element => element.textContent.includes('Prose below'));
    return { page: Number(section.dataset.pageIndex), figures,
        aboveBottom: above?.getBoundingClientRect().bottom ?? null,
        belowTop: below?.getBoundingClientRect().top ?? null };
}

async function observeNativeGraphics(page, number, prose = false) {
    await page.waitForFunction(nativeGraphicsPixels, { timeout: 30000 });
    const result = await page.evaluate(nativeGraphicsPixels);
    assert.equal(result.page, number, 'Reading must remain on the requested source page');
    if (prose) {
        assert.notEqual(result.aboveBottom, null);
        assert.notEqual(result.belowTop, null);
        assert.ok(result.figures.every(figure => figure.top >= result.aboveBottom - 1 &&
            figure.bottom <= result.belowTop + 1), 'Source figures must stay between the prose above and below');
        assert.ok(result.figures.some(figure => figure.colors[2].count > 20),
            'The native reader must preserve the separate green vector graphic');
        assert.ok(result.figures.some(({ colors }) => colors[0].count > 20 && colors[1].count > 20 &&
            colors[0].x < colors[1].x - 5), 'The main raster must preserve its red-left, blue-right source orientation');
        assert.ok(result.figures.some(({ colors }) => colors[0].count > 20 && colors[1].count > 20 &&
            Math.abs(colors[0].y - colors[1].y) > 5), 'The clipped raster must preserve its source rotation');
    }
    return result.figures.map(figure => figure.colors.map(color => color.count));
}

async function readLibrary(base) {
    const response = await fetch(base + '/api/books');
    assert.equal(response.status, 200);
    return response.json();
}

async function waitForLibrary(page, base, predicate) {
    const deadline = Date.now() + 60000;
    let books;
    do {
        books = await readLibrary(base);
        if (predicate(books)) return books;
        const errors = await page.$$eval('.reader-upload-item[data-status="failed"] .reader-upload-error',
            elements => elements.map(element => element.textContent));
        assert.deepEqual(errors, [], 'A real upload failed');
        await delay(100);
    } while (Date.now() < deadline);
    assert.fail('The uploaded books were not committed to the isolated library: ' + JSON.stringify(books));
}

// Other devices of the same account: their own browser profile (storage and device
// identity) and screen.
const PHONE = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }
};
const TABLET = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    viewport: { width: 800, height: 1280, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }
};
async function storedBook(base, id) {
    return (await fetch(base + '/api/books/' + id)).json();
}

async function eventually(check, message, timeout = 20000) {
    const deadline = Date.now() + timeout;
    do {
        const value = await check();
        if (value) return value;
        await delay(150);
    } while (Date.now() < deadline);
    assert.fail(message);
}

// The first source passage of a chapter shown on screen (scroll or paged mode).
function firstShownPassage(chapter) {
    const viewport = document.getElementById('book-viewport').getBoundingClientRect();
    const top = Math.max(0, viewport.top);
    const bottom = Math.min(innerHeight, viewport.bottom);
    for (const paragraph of document.querySelectorAll(`#book-content p[id^="${chapter}-"]`)) {
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        if (Array.from(range.getClientRects()).some(rect => rect.bottom > top && rect.top < bottom &&
            rect.right > viewport.left && rect.left < viewport.right)) return Number(paragraph.id.split('-')[1]);
    }
    return null;
}


module.exports = { openPdf, openSidebar, visibleTypography, waitForPages, openPageJump, jumpTo, visiblePassage,
    speakWord, selectionStartsView, pagedWords, pagedWordShown, installReaderSpeechDriver, readerSpokenWord,
    rememberReaderSpeechDom, readerSpeechDomIntact, withReaderSpeech, setSpeechReadingMode, openReaderSpeech,
    speechState, closeReaderSpeech, turnSpeechPage, advanceReaderSpeech, visibleIllustration, nativeGraphicsPixels,
    observeNativeGraphics, readLibrary, waitForLibrary, PHONE, TABLET,
    readReaderSettings, writeReaderSettings, patchReaderSettings, storedBook, eventually, firstShownPassage };
