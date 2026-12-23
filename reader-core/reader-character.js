// Talking to a book's character: who can be picked, their drawn face and their voice.
// reader-chat.js owns the conversation; this module shows the person and tells it who was picked.

import { wikiKey } from './wiki-links.js';
import { getLocale, live, localeTag, onLocaleChange, t } from '../frontend/src/i18n/index.js';

const FRAMES = ['idle', 'talk', 'blink'];
const GENDER_VOICES = {
    tr: { female: 'tr-TR-EmelNeural', male: 'tr-TR-AhmetNeural' },
    en: { female: 'en-US-AriaNeural', male: 'en-US-GuyNeural' }
};
// A character answers in the interface language, so only voices that speak it are offered.
const NATIVE_VOICE = { tr: /^tr-/i, en: /^en-(?:US|GB)-/i };
const isNative = name => NATIVE_VOICE[getLocale()].test(name);
const speaksLocale = name => isNative(name) || /Multilingual/i.test(name);
const PIECE_CHARS = 320;     // one request to the voice service; the first sentence goes alone so speech starts early
const POLL_MS = 3000;

/** An answer as it is said: no citations, markup, code or addresses. */
export function spokenText(markdown) {
    return String(markdown || '')
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/\[\[S\d+(?:\|[^\]\n]*)?\]\]|\[S\d+\]/g, '')
        .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, '')
        .split(/\r?\n/)
        .map(line => line.replace(/^\s*(?:[-*•>]|#{1,6}|\d+[.)])\s+/, '').replace(/[*_`#|]+/g, '').replace(/\s+([.,;:!?…])/g, '$1').replace(/\s+/g, ' ').trim())
        .filter(line => /[\p{L}\p{N}]/u.test(line))
        .map(line => /[.!?…:;,]["'”’)]*$/u.test(line) ? line : line + '.')
        .join(' ');
}

/** Whole sentences in pieces of at most `limit` characters; only a longer sentence is cut, between words. */
export function speechPieces(text, limit = PIECE_CHARS) {
    const sentences = [...new Intl.Segmenter(getLocale(), { granularity: 'sentence' }).segment(text)].flatMap(({ segment }) => {
        const parts = [];
        let rest = segment.trim();
        while (rest.length > limit) {
            const space = rest.lastIndexOf(' ', limit);
            const cut = space > 0 ? space : limit;
            parts.push(rest.slice(0, cut));
            rest = rest.slice(cut).trim();
        }
        return rest ? [...parts, rest] : parts;
    });
    const pieces = [];
    for (const sentence of sentences) {
        const last = pieces.length - 1;
        if (last > 0 && pieces[last].length + sentence.length < limit) pieces[last] += ' ' + sentence;
        else pieces.push(sentence);
    }
    return pieces;
}

/** Whether the mouth is open, from the loudness of the voice: it opens on each syllable and never stays open. */
export function createMouth() {
    let fast = 0, slow = 0, open = false, changed = -Infinity, last = null;
    // By elapsed time, not by frame: screens run anywhere from 30 to 240 frames a second.
    const follow = (passed, ms) => 1 - Math.exp(-passed / ms);
    return {
        get level() { return fast; },
        step(now, loudness, speaking) {
            const passed = last === null ? 16 : Math.min(200, now - last);
            last = now;
            fast += (loudness - fast) * follow(passed, 20);
            slow += (loudness - slow) * follow(passed, 230);
            const held = now - changed;
            let want = speaking && fast > 0.02 && fast > slow * 0.9;
            if (open && held > 170) want = false;
            if (want !== open && held > (open ? 70 : 75)) { open = want; changed = now; }
            return open;
        }
    };
}

const initial = name => [...String(name || '?').trim()][0]?.toLocaleUpperCase(localeTag()) || '?';
const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
};

export function createCharacterUi({ service, speech, settings, onSelect, beforeSpeak = () => {} }) {
    const el = id => document.getElementById(id);
    const bar = el('ai-character-bar'), who = el('ai-who'), menu = el('ai-who-menu'), sound = el('ai-sound');
    const stage = el('ai-stage'), face = el('ai-face'), note = el('ai-stage-note'), redraw = el('ai-redraw');
    const voiceSelect = el('ai-voice'), segment = el('ai-style');
    const calm = matchMedia('(prefers-reduced-motion: reduce)');

    let bookId = null, spoilerMode = 'reading', account = { provider: null, model: null, canImage: false };
    let people = [], hasWiki = false, listed = false, selected = null, drawing = null;
    let busy = false, visible = false, epoch = 0, pollTimer = 0, waiting = false, voices = null;
    const art = new Map();   // `${id} ${style}` -> promise of { idle, talk, blink }

    const person = () => people.find(item => item.id === selected?.id) || selected;
    const has = (item, style) => !!item?.art?.includes(style);
    const canStyle = style => style === 'svg' || account.canImage || has(person(), 'image');
    const style = () => settings.get('characterStyle') === 'svg' || !canStyle('image') ? 'svg' : 'image';
    const soundOn = () => settings.get('characterSound') !== false;
    const isDrawing = () => !!drawing && !drawing.error;

    function frames(item, name) {
        const key = item.id + ' ' + name;
        if (!art.has(key)) {
            const ready = service.art(item.id, name);
            ready.catch(() => art.delete(key));
            art.set(key, ready);
        }
        return art.get(key);
    }
    /** The style to show now: the picked one, or the other while this one is not drawn yet. */
    const shownStyle = item => [style(), style() === 'svg' ? 'image' : 'svg'].find(name => has(item, name)) || null;

    function icon(item) {
        const badge = element('span', 'ai-face-icon', item ? initial(item.name) : '');
        badge.setAttribute('aria-hidden', 'true');
        if (!item) badge.append(Object.assign(element('i', 'fa-solid fa-book-open')));
        const drawn = item && shownStyle(item);
        if (drawn) frames(item, drawn).then(images => {
            const image = new Image();
            image.alt = '';
            image.src = images.idle;
            badge.replaceChildren(image);
        }, () => {});
        return badge;
    }

    // --- The face ---
    const mouth = createMouth();
    let faceKey = null, images = null, frameRequest = 0, blinkUntil = 0, nextBlink = 0;

    function animate(now) {
        frameRequest = requestAnimationFrame(animate);
        const talking = !!speaking?.source;
        const open = mouth.step(now, talking ? loudness() : 0, talking);
        if (now > nextBlink) {
            if (nextBlink) blinkUntil = now + 130;
            nextBlink = now + 2400 + Math.random() * 2600;
        }
        const shown = open ? 'talk' : now < blinkUntil ? 'blink' : 'idle';
        for (const name of FRAMES) images[name].classList.toggle('on', name === shown);
        if (calm.matches) return;
        const lift = talking ? Math.sin(now / 280) * 1.8 - mouth.level * 10 : Math.sin(now / 1500);
        const turn = talking ? Math.sin(now / 560) * 1.1 : Math.sin(now / 2600) * 0.3;
        face.style.transform = `translateY(${lift.toFixed(2)}px) rotate(${turn.toFixed(2)}deg)`;
    }
    function runFace() {
        cancelAnimationFrame(frameRequest);
        frameRequest = visible && images && !stage.hidden ? requestAnimationFrame(animate) : 0;
    }
    async function showFace(item) {
        const drawn = item && shownStyle(item), key = item ? item.id + ' ' + drawn : null;
        if (key === faceKey) return;
        faceKey = key;
        images = null;
        face.style.transform = '';
        face.replaceChildren(...(item ? [element('span', 'ai-face-letter', initial(item.name))] : []));
        if (!drawn) return;
        const sources = await frames(item, drawn).catch(() => null);
        if (faceKey !== key) return;
        if (!sources) return;
        images = Object.fromEntries(FRAMES.map(name => {
            const image = new Image();
            image.alt = '';
            image.src = sources[name];
            return [name, image];
        }));
        face.replaceChildren(...Object.values(images));
        runFace();
    }

    // --- The voice ---
    let audio = null, speaking = null;

    /** Browsers let sound begin only from the reader's own action, so sending a message opens the way. */
    function unlock() {
        if (!speech) return;
        if (!audio) {
            const context = new AudioContext();
            const analyser = context.createAnalyser();
            analyser.fftSize = 512;
            analyser.connect(context.destination);
            if (navigator.audioSession) navigator.audioSession.type = 'playback';
            audio = { context, analyser, samples: new Float32Array(512) };
        }
        void audio.context.resume().catch(() => {});
    }
    function loudness() {
        audio.analyser.getFloatTimeDomainData(audio.samples);
        let sum = 0;
        for (const value of audio.samples) sum += value * value;
        return Math.sqrt(sum / audio.samples.length);
    }
    const voiceOf = item => {
        if (item?.voice && speaksLocale(item.voice)) return item.voice;
        const own = GENDER_VOICES[getLocale()];
        return own[item?.gender] || own.female;
    };

    async function say(text, voice, signal) {
        const chunks = [];
        for await (const event of speech.stream(text, voice, 1, signal)) if (event.audio) chunks.push(event.audio);
        signal.throwIfAborted();
        return chunks.length ? audio.context.decodeAudioData(await new Blob(chunks).arrayBuffer()) : null;
    }
    const play = (buffer, run) => new Promise(resolve => {
        const source = run.source = audio.context.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.analyser);
        source.onended = resolve;
        source.start();
    });
    function stop() {
        if (!speaking) return;
        const run = speaking;
        speaking = null;
        run.controller.abort();
        try { run.source?.stop(); } catch { /* It had not begun. */ }
        if (run.button) live(run.button, 'textContent', () => t('characterChat.listen'));
    }
    async function speak(text, button = null) {
        stop();
        const pieces = speechPieces(spokenText(text));
        if (!speech || !pieces.length) return;
        unlock();
        beforeSpeak();
        const run = speaking = { controller: new AbortController(), source: null, button };
        const { signal } = run.controller, voice = voiceOf(person());
        if (button) live(button, 'textContent', () => t('characterChat.stop'));
        try {
            let next = say(pieces[0], voice, signal);
            for (let i = 0; i < pieces.length; i++) {
                const buffer = await next;
                if (signal.aborted) return;
                next = i + 1 < pieces.length ? say(pieces[i + 1], voice, signal) : null;
                next?.catch(() => {});
                if (buffer) await play(buffer, run);
                if (signal.aborted) return;
                run.source = null;
            }
        } catch (error) {
            if (!signal.aborted) setNote(t('characterChat.voiceFailed', { error: error.message }));
        } finally {
            if (speaking === run) stop();
        }
    }

    async function loadVoices() {
        if (voices || !speech) return;
        voices = [];
        try {
            voices = await speech.voices();
        } catch { voices = null; return; }
        render();
    }
    const voiceLabel = voice => {
        const name = voice.name.split('-').at(-1).replace(/(?:Multilingual)?Neural$/, '');
        const kind = /Multilingual/i.test(voice.name) ? 'voiceMultilingual' : /^en-GB-/i.test(voice.name) ? 'voiceBritish' : 'voiceNative';
        return t('characterChat.' + kind, { name });
    };

    // --- Drawing ---
    function setNote(text = '') {
        note.textContent = text;
        note.hidden = !text;
    }
    async function draw() {
        const item = person();
        if (!item || !bookId || !account.provider) return;
        // One drawing at a time per account: this one follows if it is still wanted then.
        if (isDrawing()) { waiting = true; render(); return; }
        const now = epoch, wanted = style();
        drawing = { id: item.id, style: wanted, status: t('characterChat.drawStarting') };
        render();
        try {
            const result = await service.draw({
                characterId: item.id, bookId, style: wanted, provider: account.provider, model: account.model, spoilerMode
            });
            if (now !== epoch) return;
            drawing = result.drawing;
            poll();
        } catch (error) {
            if (now !== epoch) return;
            drawing = { id: item.id, style: wanted, error: error.message };
        }
        render();
    }
    function poll() {
        clearTimeout(pollTimer);
        const now = epoch, before = drawing;
        pollTimer = setTimeout(async () => {
            const result = await service.drawing().catch(() => null);
            if (now !== epoch) return;
            if (result) drawing = result.drawing;
            if (isDrawing()) { render(); poll(); return; }
            if (!drawing) {
                art.delete(before.id + ' ' + before.style);
                if (faceKey === before.id + ' ' + before.style) faceKey = null;
                await refresh(now);
                if (now !== epoch) return;
            }
            render();
            if (waiting) { waiting = false; drawMissing(); }
        }, POLL_MS);
    }
    function drawMissing() {
        if (selected && !has(person(), style())) void draw();
    }

    // --- Who ---
    async function refresh(now = epoch) {
        const result = await service.list({ bookId, spoilerMode });
        if (now !== epoch) return;
        ({ characters: people, hasWiki, drawing } = result);
        listed = true;
    }
    function closeMenu(focus = false) {
        if (menu.hidden) return;
        menu.hidden = true;
        who.setAttribute('aria-expanded', 'false');
        if (focus) who.focus();
    }
    function pick(id) {
        closeMenu(true);
        if ((selected?.id || null) === id) return;
        selected = id ? { ...people.find(item => item.id === id) } : null;
        if (selected) void loadVoices();
        stop();
        onSelect(selected);
        render();
        drawMissing();
    }
    function renderMenu() {
        const option = (item, title, detail) => {
            const button = element('button', 'ai-who-option');
            const text = element('span', 'ai-who-text', title);
            text.append(element('small', '', detail));
            button.type = 'button';
            button.setAttribute('role', 'menuitemradio');
            button.setAttribute('aria-checked', String((selected?.id || null) === (item?.id || null)));
            button.append(icon(item), text);
            button.onclick = () => pick(item?.id || null);
            return button;
        };
        menu.replaceChildren(
            option(null, t('characterChat.assistant'), t('characterChat.assistantHint')),
            ...people.map(item => option(item, item.name, t(item.art.length ? 'characterChat.drawn' : 'characterChat.drawnOnPick')))
        );
        if (people.length) return;
        const empty = element('p', 'ai-who-empty', !listed ? t('characterChat.loading') : hasWiki
            ? t('characterChat.noneYet')
            : t('characterChat.fromWiki') + ' ');
        if (listed && !hasWiki) {
            const link = element('a', '', t('characterChat.makeWiki'));
            link.href = '/wiki';
            empty.append(link);
        }
        menu.append(empty);
    }

    function render() {
        const item = selected && person();
        bar.hidden = !bookId && !item;
        who.disabled = busy;
        const name = item ? item.name : t('characterChat.assistant');
        who.replaceChildren(icon(item), element('b', '', name), element('i', 'fa-solid fa-chevron-down'));
        who.setAttribute('aria-label', t('characterChat.talkingTo', { name }));
        sound.hidden = !item || !speech;
        sound.setAttribute('aria-pressed', String(soundOn()));
        sound.textContent = t(soundOn() ? 'characterChat.soundOn' : 'characterChat.soundOff');
        if (!menu.hidden) renderMenu();

        segment.hidden = stage.hidden = !item;
        stage.closest('#personal-ai').classList.toggle('has-character', !!item);
        void showFace(item);
        runFace();
        if (!item) return;
        for (const button of segment.querySelectorAll('[data-style]')) {
            const possible = canStyle(button.dataset.style);
            button.setAttribute('aria-pressed', String(button.dataset.style === style()));
            button.disabled = !possible;
            button.title = possible ? '' : t('characterChat.noImages');
        }
        const mine = drawing?.id === item.id && drawing.style === style() ? drawing : null;
        const drawable = !!bookId && people.some(other => other.id === item.id);
        setNote(mine ? mine.error || mine.status : isDrawing() && waiting ? t('characterChat.drawWaiting') : '');
        stage.classList.toggle('drawing', !!mine && !mine.error);
        redraw.hidden = !drawable || isDrawing();
        redraw.textContent = t(has(item, style()) ? 'characterChat.redraw' : 'characterChat.draw');
        voiceSelect.hidden = !speech || !voices?.length || !drawable;
        if (!voiceSelect.hidden) {
            const offered = voices.filter(voice => speaksLocale(voice.name)).sort((a, b) => isNative(b.name) - isNative(a.name));
            voiceSelect.replaceChildren(...offered.map(voice => new Option(voiceLabel(voice), voice.name)));
            voiceSelect.value = voiceOf(item);
        }
    }

    who.onclick = () => {
        if (!menu.hidden) { closeMenu(); return; }
        menu.hidden = false;
        who.setAttribute('aria-expanded', 'true');
        renderMenu();
        (menu.querySelector('[aria-checked="true"]') || menu.querySelector('button'))?.focus({ preventScroll: true });
    };
    menu.onkeydown = event => {
        const options = [...menu.querySelectorAll('button')], at = options.indexOf(document.activeElement);
        const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: options.length - 1 }[event.key];
        if (next != null) {
            event.preventDefault();
            options[(next + options.length) % options.length].focus();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeMenu(true);
        } else if (event.key === 'Tab') closeMenu();
    };
    document.addEventListener('pointerdown', event => { if (!bar.contains(event.target)) closeMenu(); });
    sound.onclick = () => {
        settings.set('characterSound', !soundOn());
        if (!soundOn()) stop();
        render();
    };
    for (const button of segment.querySelectorAll('[data-style]')) button.onclick = () => {
        settings.set('characterStyle', button.dataset.style);
        render();
        drawMissing();
    };
    redraw.onclick = () => void draw();
    voiceSelect.onchange = async () => {
        const item = people.find(other => other.id === selected?.id);
        if (!item) return;
        item.voice = voiceSelect.value;
        void speak(t('characterChat.greeting', { name: item.name }));
        try { await service.update(item.id, { voice: item.voice, bookId, spoilerMode }); }
        catch (error) { setNote(error.message); }
    };

    onLocaleChange(() => {
        // The voice being heard speaks the other language.
        stop();
        render();
    });

    return {
        /** The characters of a book, up to the reading position. */
        async load(next) {
            const now = ++epoch;
            visible = true;
            clearTimeout(pollTimer);
            waiting = false;
            if (next.bookId !== bookId) { people = []; listed = false; drawing = null; }
            ({ bookId, spoilerMode } = next);
            render();
            if (!bookId) return;
            try { await refresh(now); }
            catch (error) { if (now === epoch) { listed = true; console.warn('Karakterler alınamadı:', error.message); } }
            if (now !== epoch) return;
            render();
            if (isDrawing()) poll();
        },
        /** The character of an opened chat ({ id, name }), or null for the assistant. */
        show(character) {
            if (character?.id === selected?.id) return;
            stop();
            selected = character ? { ...character, art: [] } : null;
            if (selected) void loadVoices();
            render();
        },
        /** Picks someone of the loaded list by name; false when the reader has not met them yet. */
        meet(name) {
            const found = people.find(item => wikiKey(item.name) === wikiKey(name));
            if (found) pick(found.id);
            return !!found;
        },
        selected: () => selected && person(),
        get spoilerMode() { return spoilerMode; },
        get bookId() { return bookId; },
        setAccount(next) { account = next; render(); },
        setBusy(value) { busy = value; who.disabled = value; if (value) closeMenu(); },
        unlock: () => { if (selected && soundOn()) unlock(); },
        answered: (text, button) => { if (selected && soundOn()) void speak(text, button); },
        listenButton(text) {
            const button = live(element('button', 'ai-listen'), 'textContent', () => t('characterChat.listen'));
            button.type = 'button';
            button.onclick = () => { if (speaking?.button === button) stop(); else void speak(text, button); };
            return button;
        },
        canSpeak: () => !!speech,
        stop,
        close() {
            epoch++;
            visible = false;
            clearTimeout(pollTimer);
            closeMenu();
            stop();
            runFace();
        },
        reset() {
            bookId = selected = drawing = null;
            people = [];
            listed = false;
            art.clear();
            render();
        }
    };
}
