import { localeTag, onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { wordOnScreen, readingBounds, READER_BLOCKS, caretFromPoint } from './reader-link-history.js';

const excludedSelector = 'script,style,noscript,template,svg,canvas,iframe,object,audio,video,[data-reader-ui],[hidden],[aria-hidden="true"],button,input,select,textarea,[role="button"],[role="dialog"],[contenteditable="true"],[data-pdf-layout]:not([data-pdf-layout="original-only"]) .pdf-page-image-column,.pdf-image-footer,.pdf-render-status,.pdf-link-layer,.pdf-text-status,.pdf-empty-text,.pdf-equation,[data-latex],.katex,math';
const clickExcludedSelector = `${excludedSelector},a,[role="link"],label`;

// The language a page is written in, from its text (a document's declared language is often wrong or missing): a
// script of its own (Japanese by its kana among kanji), else the Latin-script language whose common words and letters
// it uses most. `declared` (a lang attribute) answers when the text tells nothing. Two-letter codes.
const SCRIPTS = [['ja', /[\u3040-\u30ff]/gu, 0.05], ['ko', /[\uac00-\ud7af]/gu, 0.3], ['zh', /[\u4e00-\u9fff]/gu, 0.3],
    ['ar', /[\u0600-\u06ff]/gu, 0.3], ['he', /[\u0590-\u05ff]/gu, 0.3], ['el', /[\u0370-\u03ff]/gu, 0.3],
    ['th', /[\u0e00-\u0e7f]/gu, 0.3], ['hi', /[\u0900-\u097f]/gu, 0.3], ['ka', /[\u10a0-\u10ff]/gu, 0.3],
    ['hy', /[\u0530-\u058f]/gu, 0.3], ['ru', /[\u0400-\u04ff]/gu, 0.3]];
const COMMON_WORDS = {
    en: 'the and of to in is that it was for with as on be by this are from at not have you he she they',
    tr: 've bir bu da de için ile çok olarak daha gibi ama ne kadar sonra ya olan değil ben sen o biz şey var',
    de: 'der die und das ist nicht zu den von mit sich des auf für ein eine dem im auch es ich',
    fr: 'le la les et des est une un que du pour dans pas qui sur au avec ce il elle je',
    es: 'el la los las de que y en un una es por con para del se no su lo como',
    it: 'il la di che è un una per non sono del della con si le gli lo come anche',
    pt: 'o a os as de que e do da em um uma para com não é se no na mais como',
    nl: 'de het een en van is dat niet in op te zijn met voor die ik je',
    pl: 'i w nie się na że z do jest to jak ale po co tak',
    sv: 'och att det som en är på av för med till den inte har jag'
};
const COMMON_SETS = Object.fromEntries(Object.entries(COMMON_WORDS).map(([code, words]) => [code, new Set(words.split(' '))]));
const OWN_LETTERS = { tr: /[ğışİ]/gu, de: /[ßäöü]/gu, es: /[ñ¿¡]/gu, pt: /[ãõ]/gu, pl: /[łśźżąęń]/gu, fr: /[œçêèàù]/gu, sv: /[åäö]/gu };

export function guessLanguage(text, declared = '') {
    const sample = String(text || '').slice(0, 4000);
    const letters = (sample.match(/\p{L}/gu) || []).length;
    const fallback = /^[a-z]{2,3}/i.exec(declared || '')?.[0].toLowerCase() || null;
    if (letters < 20) return fallback;
    for (const [code, pattern, share] of SCRIPTS) {
        if ((sample.match(pattern) || []).length >= share * letters) {
            return code === 'ru' && /[іїєґ]/u.test(sample) ? 'uk' : code;
        }
    }
    const words = sample.toLocaleLowerCase().match(/\p{L}+/gu) || [];
    let best = null, bestScore = 0;
    for (const [code, common] of Object.entries(COMMON_SETS)) {
        let score = words.reduce((sum, word) => sum + (common.has(word) ? 1 : 0), 0);
        if (OWN_LETTERS[code]) score += 0.5 * (sample.match(OWN_LETTERS[code]) || []).length;
        if (score > bestScore) { best = code; bestScore = score; }
    }
    return bestScore >= 3 ? best : fallback || best;
}

function readableTextWalker(root) {
    return root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: node => node.parentElement?.closest(excludedSelector) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });
}

// The first 4000 characters a reader reads in `root`: an EPUB chapter's own <style> came first and its CSS
// ("margin: 0em; … a { … }") read as Portuguese.
function readableSample(root) {
    if (!root) return '';
    const walker = readableTextWalker(root);
    let text = '';
    for (let node; text.length < 4000 && (node = walker.nextNode());) text += node.textContent;
    return text;
}

const STRETCH_LIMIT = 1900;   // the server takes at most 2000 characters
const AHEAD = 4;

// How fast a voice really speaks (measured 2026-10-28 in real Chrome and Edge, docs/agents/incident-log.md): `max` the
// fastest speed it reaches, `rate(speed)` what it is given for a speed. The TTS API and Edge's own Microsoft voices (the
// same service) speak at most 2x; faster rates speak at 2x, and the TTS API's audio played faster by the browser stalled
// mid-sentence in every run above 2x (the service sends new text's audio only 0.6-2x as fast as it plays). Chrome's
// Google voices speak 4^(rate - 1) times as fast (rate 1.5: 2x, rate 2: 4x) and say nothing, never ending, above rate 2.
// The system's own voices were not measured: they get the speed as their rate, as before.
export function voiceSpeed(voice) {
    if (voice?.api || (voice && !voice.localService && /Online \(Natural\)/u.test(voice.name))) {
        return { max: 2, rate: speed => Math.min(speed, 2) };
    }
    if (voice && !voice.localService && /^Google /u.test(voice.name)) {
        return { max: 4, rate: speed => 1 + Math.log2(Math.min(speed, 4)) / 2 };
    }
    return { max: Infinity, rate: speed => speed };
}

/** Text kept for screen readers only (a clipped box of a pixel, "visually hidden"): no one sees it read. */
export function screenReaderOnly(element, style = element.ownerDocument.defaultView.getComputedStyle(element)) {
    if (style.position !== 'absolute' || !/hidden|clip/u.test(style.overflow)) return false;
    const rect = element.getBoundingClientRect();
    return rect.width <= 1 && rect.height <= 1;
}

/** The same blocks as collect() for the next PDF page before it enters the document. */
function* detachedPositions(root) {
    const document = root.ownerDocument;
    const walker = document.createTreeWalker(root, 1, {
        acceptNode: element => element.matches(excludedSelector) ? 2 : element.dataset.ttsText !== undefined || element.classList.contains('pdf-plain-row') ? 1 : 3
    });
    for (let first = walker.nextNode(); first;) {
        let text = first.dataset.ttsText;
        if (text !== undefined) first = walker.nextNode();
        else {
            text = '';
            do {
                const nodes = readableTextWalker(first);
                for (let node; (node = nodes.nextNode());) text += node.textContent;
                first = walker.nextNode();
            } while (first?.classList.contains('pdf-plain-row') && !first.classList.contains('pdf-plain-break'));
        }
        if (text.trim()) yield { entry: { text }, offset: text.search(/\S/u) };
    }
}

/** The text a voice is given: a word broken across lines ("communi-\ncation") joined, other line breaks a space.
 * map[i]: the index in `text` of the voice text's character i (word boundaries come back in the voice's text). */
export function speakable(text) {
    let spoken = '';
    const map = [];
    for (let i = 0; i < text.length; i++) {
        const character = text[i];
        if (character === '-' && text[i + 1] === '\n' && /\p{L}/u.test(text[i - 1] || '') && /\p{Ll}/u.test(text[i + 2] || '')) { i++; continue; }
        spoken += character === '\n' ? ' ' : character;
        map.push(i);
    }
    return { text: spoken, map };
}

// A stretch read in one go, of about `target` characters: it ends after a sentence (at least one, if that is no
// longer than STRETCH_LIMIT), or where a heading's or a paragraph's line ends (a blank line, or a line much
// shorter than the block's lines without a sentence's end or a hyphen: a voice pauses there); a line broken
// inside a sentence never ends one. Without such an end it is cut between words.
export function stretch(text, target = 320, lead = 0, limit = STRETCH_LIMIT) {
    const lines = text.split('\n');
    // (`lead`: how much of the first line stands before the text: a line is short by its whole length)
    if (lead) lines[0] = ' '.repeat(lead) + lines[0];
    const lengths = lines.map(line => line.trimEnd().length).filter(Boolean).sort((a, b) => a - b);
    const usual = lengths[lengths.length >> 1] || 0;
    // A full stop before a lower-case word or a number is an abbreviation's ("Chap. 6", "Fig. 9.1", "e.g. the").
    const ends = [...text.matchAll(/[.!?。！？…](?=\s|$)/gu)]
        .filter(match => match[0] !== '.' || !/^\s+[\p{Ll}\d]/u.test(text.slice(match.index + 1, match.index + 4)))
        .map(match => ({ at: match.index + 1, hard: false }));
    // A short line ends a stretch only before a longer one (a heading over its paragraph): short lines in a row
    // (code, a table, a list) read on, or each would be a stretch of a second.
    const short = line => line.trimEnd().length < 0.6 * usual;
    let start = -lead;
    lines.forEach((line, k) => {
        const end = start + line.length;
        const trimmed = line.trim();
        if (end < text.length && (!trimmed || short(line) && !/[.!?;:,。！？…\-‐]$/u.test(trimmed) && !short(lines[k + 1] || ''))) {
            ends.push({ at: end, hard: true });
        }
        start = end + 1;
    });
    ends.sort((a, b) => a.at - b.at);
    let cut = 0;
    for (const end of ends) {
        if (end.at <= 0 || end.at <= cut) continue;
        if (cut && end.at > target) break;
        if (end.at > limit) break;
        cut = end.at;
        if (end.hard) break;
    }
    if (!cut && text.length > limit) {
        const before = text.slice(0, limit + 1);
        const clause = [...before.matchAll(/[,;:،，；](?=\s)/gu)].at(-1);
        if (clause && clause.index >= target / 2) cut = clause.index + 1;
        else cut = Math.max(0, before.search(/\s+\S*$/u));
    }
    if (!cut) cut = Math.min(text.length, STRETCH_LIMIT);
    return text.slice(0, cut).trimEnd();
}

// Plan playback and prefetch with the same cuts. A table of contents can have dozens of one-second rows:
// send adjacent short blocks together, but retain the exact source position of every boundary in the audio.
export function* speechBatches(positions, voice, index = 0) {
    const targets = /Multilingual/iu.test(voice) ? [90, 140, 180] : [220, 360, 480];
    let batch;
    for (const position of positions) {
        const { entry } = position;
        let offset = position.offset;
        while (offset < entry.text.length) {
            const remaining = entry.text.slice(offset).trimEnd();
            if (!remaining) break;
            if (batch && batch.text.length + remaining.length + 2 > batch.target) {
                yield batch;
                batch = null;
            }
            if (!batch) batch = { text: '', spans: [], target: targets[Math.min(index++, targets.length - 1)] };
            const lead = offset - (entry.text.lastIndexOf('\n', offset - 1) + 1);
            const piece = batch.text ? remaining : stretch(remaining, batch.target, lead, batch.target * 2);
            const { text, map } = speakable(piece);
            if (batch.text) batch.text += /[.!?。！？…:]$/u.test(batch.text) ? ' ' : '. ';
            batch.spans.push({ start: batch.text.length, entry, offset, map });
            batch.text += text;
            offset += piece.length;
            batch.end = { entry, offset };
            if (piece.length === remaining.length) break;
            yield batch;
            batch = null;
            while (/\s/u.test(entry.text[offset] || '')) offset++;
        }
    }
    if (batch) yield batch;
}

const languageName = code => { try { return new Intl.DisplayNames([localeTag()], { type: 'language' }).of(code) || code; } catch { return code; } };

// The reader's sections: the <section> children of its content.
function readerSection(content, node) {
    for (let element = node?.nodeType === 1 ? node : node?.parentElement;
        element && element !== content; element = element.parentElement) {
        if (element.parentElement === content && element.tagName === 'SECTION') return element;
    }
    return null;
}

// The book's original text nodes are the position model. Neither the paragraph
// highlight nor the optional CSS word highlight changes those nodes or selection.
// `cloud`: the TTS API engine (reader-cloud-speech.js) and `cloudVoices()` its voices [{ name, locale }], where the
// platform has them (Local/VPS); `engineSelect` chooses it ('api') or the browser's own voices ('browser').
// `nextSection(section, direction, live)`: the section after (or before) one, or null at the end; returning the
// section being read itself says it grew (text added to the page as it comes), and reading goes on after what was read.
// `peekNext(section, ahead)`: the text of a later PDF page as a detached element, or null at the end.
// Outside the reader (the browser extension, extension/): `sectionOf(node)` the section a node is read in,
// `markBlock(block, previous)` marks the block read (null: none) instead of its `tts-highlight` class, and the
// choices are kept in `storage` ({ getItem, setItem }) instead of the page's localStorage.
export function createReaderTts({ content, getRoots, getStartWord, getContext, reveal,
    nextSection, onPosition, onState, speedSelect, voiceSelect, engineSelect = null, cloud = null, cloudVoices = null, peekNext = null,
    sectionOf = node => readerSection(content, node), storage = null,
    markBlock = (block, previous) => { previous?.classList.remove('tts-highlight'); block?.classList.add('tts-highlight'); } }) {
    const document = content.ownerDocument;
    const view = document.defaultView;
    const synthesis = view.speechSynthesis;
    let active = false;
    let playing = false;
    let generation = 0;
    let bookId = null;
    let current = null;
    let run = null;
    let pending = null;
    let following = true;
    let highlightedBlock = null;
    let voices = [];
    let apiVoices = [], apiLoading = null, apiFailedAt = 0;
    const brokenVoices = new Set();   // TTS API voices the service gave no audio for after all attempts
    let pageLanguage = null;
    // Voices that give no word boundaries (Chrome's Google voices): read a sentence per utterance, and within it the
    // highlight follows the speech at the speed measured on earlier sentences (characters per second at rate 1).
    const quietVoices = new Set(), talkingVoices = new Set();
    let pace = 14;
    const ownScrolls = new WeakMap();
    let revealing = false;
    let pointer = null;

    function preference(key) {
        try { return (storage || view.localStorage).getItem(key); } catch { return null; }
    }

    function savePreference(key, value) {
        try { (storage || view.localStorage).setItem(key, value); } catch { /* Storage may be disabled. */ }
    }

    function context() {
        return getContext() || {};
    }

    function notify() {
        onState?.({ active, playing, buffering: playing && (run ? !!run.buffering : !!apiLoading && useApi()) });
    }

    function isCurrent(token, id) {
        return active && generation === token && bookId === id && context().bookId === id;
    }

    function shown(element) {
        if (element.matches(excludedSelector) || element.dataset.loaded === 'false') return false;
        const style = view.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' &&
            !screenReaderOnly(element, style);
    }

    function sourceRoots() {
        const roots = [...(getRoots() || [])].filter(root => root?.isConnected && content.contains(root));
        return roots.filter((root, index) => !roots.some((other, otherIndex) =>
            otherIndex !== index && (other === root ? otherIndex < index : other.contains(root))));
    }

    // Nested blocks own only their own text, so a <li><p> or nested <div> is never
    // spoken twice. Contiguous inline runs stay together, including split words.
    // With a section, only that section's text is walked.
    // `unseen`: a section the reader keeps out of sight (the next page in paged mode) is read as if it were shown, so its
    // first stretch can be asked for before the page turns.
    function collect(onlySection = null, unseen = false) {
        const entries = [];
        const readable = element => unseen ? !element.matches(excludedSelector) && element.dataset.loaded !== 'false' : shown(element);
        let paragraph = null;   // the first row of a plain text page's paragraph
        function append(block, root, node, text) {
            if (!text) return;
            let entry = entries.at(-1);
            if (!entry || entry.block !== block || entry.root !== root || entry.canonical) {
                entry = { block, root, section: sectionOf(block), text: '', pieces: [], canonical: false };
                entries.push(entry);
            }
            const start = entry.text.length;
            entry.text += text;
            entry.pieces.push({ node, start, end: entry.text.length });
        }
        function canonical(element, root) {
            const text = element.dataset.ttsText;
            if (!text.trim()) return;
            const pieces = [];
            let cursor = 0;
            function gather(node) {
                if (node.nodeType === 3) {
                    const value = node.textContent;
                    if (!value) return;
                    const start = text.indexOf(value, cursor);
                    if (start >= 0) {
                        pieces.push({ node, start, end: start + value.length });
                        cursor = start + value.length;
                    }
                    return;
                }
                if (node.nodeType !== 1 || !readable(node)) return;
                for (const child of node.childNodes) gather(child);
            }
            for (const child of element.childNodes) gather(child);
            if (pieces.length) entries.push({ block: element, root, section: sectionOf(element),
                text, pieces, canonical: true });
        }
        function walk(node, root, block) {
            if (node.nodeType === 3) {
                append(block, root, node, node.textContent);
                return;
            }
            if (node.nodeType !== 1 || !readable(node)) return;
            if (node.hasAttribute('data-tts-text')) {
                canonical(node, root);
                return;
            }
            let owner = node.matches(READER_BLOCKS) ? node : block;
            // A text-layer page in plain text sets each line as a row: the rows of one paragraph (no break before
            // them) are one block, read in one go rather than line by line.
            if (node.classList.contains('pdf-plain-row')) {
                if (node.classList.contains('pdf-plain-break') || paragraph?.parentElement !== node.parentElement) paragraph = node;
                else owner = paragraph;
            }
            for (const child of node.childNodes) {
                if (child.nodeType === 1 && child.tagName === 'BR') {
                    // A source line break separates words without inventing a DOM node.
                    const entry = entries.at(-1);
                    if (entry?.block === owner && entry.root === root) entry.text += '\n';
                } else walk(child, root, owner);
            }
        }
        for (const root of sourceRoots()) {
            if (onlySection && sectionOf(root) !== onlySection) continue;
            let allowed = true;
            for (let parent = root.parentElement; parent; parent = parent.parentElement) {
                if (!readable(parent)) { allowed = false; break; }
            }
            if (allowed) walk(root, root, root);
        }
        return entries.filter(entry => {
            entry.words = [...entry.text.matchAll(/\S+/gu)].map(match =>
                ({ start: match.index, end: match.index + match[0].length }));
            return entry.section && entry.words.some(word =>
                entry.pieces.some(piece => piece.start <= word.start && piece.end > word.start) &&
                entry.pieces.some(piece => piece.start < word.end && piece.end >= word.end));
        });
    }

    function wordAt(entry, offset) {
        return entry.words.find(word => word.end > offset) || null;
    }

    function wordRange(entry, word) {
        if (!word) return null;
        const first = entry.pieces.find(piece => piece.start <= word.start && piece.end > word.start);
        const last = entry.pieces.find(piece => piece.start < word.end && piece.end >= word.end);
        if (!first?.node.isConnected || !last?.node.isConnected) return null;
        const range = document.createRange();
        range.setStart(first.node, word.start - first.start);
        range.setEnd(last.node, word.end - last.start);
        return range;
    }

    function fromRange(range, entries, onward = false) {
        if (!range || !content.contains(range.startContainer)) return null;
        for (const entry of entries) {
            const piece = entry.pieces.find(part => part.node === range.startContainer &&
                range.startOffset >= 0 && range.startOffset < part.end - part.start);
            if (!piece) continue;
            const offset = piece.start + range.startOffset;
            const word = wordAt(entry, offset);
            const sourceRange = wordRange(entry, word);
            if (sourceRange) return { entry, offset: word.start, range: sourceRange };
        }
        // `onward`: a start word the voice does not read (a formula, text for screen readers only) starts at the
        // first word read after it.
        for (const entry of onward ? entries : []) {
            const piece = entry.pieces.find(part => range.startContainer.compareDocumentPosition(part.node) & Node.DOCUMENT_POSITION_FOLLOWING);
            const word = piece && wordAt(entry, piece.start);
            const sourceRange = word && wordRange(entry, word);
            if (sourceRange) return { entry, offset: word.start, range: sourceRange };
        }
        return null;
    }

    function validPosition(position = current) {
        return !!position && active && context().bookId === bookId &&
            position.entry.section.isConnected && content.contains(position.range.startContainer) &&
            content.contains(position.range.endContainer);
    }

    function clearHighlight() {
        if (highlightedBlock) markBlock(null, highlightedBlock);
        highlightedBlock = null;
        view.CSS?.highlights?.delete('reader-tts-word');
    }

    function highlight(position) {
        if (highlightedBlock !== position.entry.block) {
            markBlock(position.entry.block, highlightedBlock);
            highlightedBlock = position.entry.block;
        }
        if (view.CSS?.highlights && typeof view.Highlight === 'function') {
            view.CSS.highlights.set('reader-tts-word', new view.Highlight(position.range));
        }
    }

    function bounds() {
        return readingBounds(content.closest('#book-viewport') || content.parentElement, context().paged);
    }

    function onScreen(position = current) {
        return validPosition(position) && wordOnScreen(position.range, bounds(), position.entry.block);
    }

    function scrollPosition(target) {
        return target === view ? { left: view.scrollX, top: view.scrollY }
            : { left: target.scrollLeft, top: target.scrollTop };
    }

    function followPosition() {
        if (!validPosition() || context().busy) return;
        if (!following && onScreen()) following = true;
        if (!following) return;
        const targets = [view];
        for (let parent = current.range.startContainer.parentElement; parent; parent = parent.parentElement) {
            targets.push(parent);
        }
        const before = targets.map(scrollPosition);
        revealing = true;
        try { reveal?.(current.range); } finally {
            targets.forEach((target, index) => {
                const after = scrollPosition(target);
                if (after.left !== before[index].left || after.top !== before[index].top) ownScrolls.set(target, after);
            });
            revealing = false;
        }
    }

    function setPosition(entry, offset) {
        const word = wordAt(entry, offset);
        const range = wordRange(entry, word);
        if (!range) return false;
        const token = generation;
        current = { entry, offset: word.start, range };
        highlight(current);
        onPosition?.(range);
        if (isCurrent(token, bookId)) followPosition();
        return true;
    }

    function cancel() {
        // Invalidate first: some implementations synchronously emit cancellation
        // errors, and others deliver them after the replacement utterance starts.
        generation++;
        run = null;
        pending = null;
        synthesis?.cancel();
        cloud?.cancel();
        streak = 0;
    }

    const useApi = () => Boolean(cloud) && engineSelect?.value === 'api';
    function selectedVoice() {
        if (useApi()) {
            const voice = apiVoices.find(entry => 'api:' + entry.name === voiceSelect?.value);
            return voice ? { name: voice.name, lang: voice.locale, api: true } : null;
        }
        return voices.find(voice => voice.name === voiceSelect?.value) || null;
    }

    // Number of batches since Play, shared with the lookahead planner.
    let streak = 0;

    function stop() {
        active = false;
        playing = false;
        cancel();
        current = null;
        bookId = null;
        following = true;
        clearHighlight();
        notify();
    }

    function fail(error, token, id) {
        if (!isCurrent(token, id)) return;
        playing = false;
        cancel();
        console.warn('Reader TTS stopped at the current word:', error);
        notify();
    }

    function* sectionBatches(entries, start, voiceName, index) {
        function* positions() {
            if (start) yield start;
            for (const entry of entries) {
                const position = firstPosition(entry);
                if (position) yield position;
            }
        }
        yield* speechBatches(positions(), voiceName, index);
    }

    // Each section has its own playback positions. Never combine the hidden next page with the visible one.
    let preparing = 0;
    function prepareNext(section, batches, voiceName, rate) {
        const texts = [];
        const take = pieces => {
            for (const piece of pieces) {
                texts.push(piece.text);
                if (texts.length >= AHEAD) break;
            }
        };
        const asked = ++preparing, token = generation;
        take(batches);
        while (texts.length < AHEAD && section?.nextElementSibling?.tagName === 'SECTION') {
            const next = section.nextElementSibling;
            if (next.dataset.loaded === 'false' || next.querySelector('.pdf-page-text[aria-busy="true"]')) break;
            const list = collect(next, true);
            if (!list.length && next.querySelector('.pdf-page-text:not(:has(.pdf-empty-text))')?.textContent.trim()) break;
            section = next;
            take(sectionBatches(list, null, voiceName, streak + texts.length));
        }
        const more = texts.length < AHEAD && !!peekNext;
        cloud.prepare(texts, voiceName, rate, more);
        if (!more) return;
        // An empty verso shouldn't cost another network round trip at playback. Bound both the number
        // of pages inspected and the number of speech requests, even in a book with no text.
        void (async () => {
            for (let ahead = 1; ahead <= AHEAD && texts.length < AHEAD; ahead++) {
                const page = await peekNext(section, ahead);
                if (asked !== preparing || token !== generation) return;
                if (!page) break;
                take(speechBatches(detachedPositions(page), voiceName, streak + texts.length));
                cloud.prepare(texts, voiceName, rate, true);
            }
        })().catch(() => {}).finally(() => {
            if (asked === preparing && token === generation) cloud.prepare(texts, voiceName, rate);
        });
    }

    function speak(position) {
        const token = generation;
        const id = bookId;
        if (!isCurrent(token, id) || !synthesis && !useApi() || !position) return false;
        if (!setPosition(position.entry, position.offset) || !isCurrent(token, id)) return false;
        const entry = current.entry;
        const api = useApi();
        // A very long unbroken word can span requests. The highlight starts at the word, playback resumes inside it.
        const offset = position.offset;
        const selected = selectedVoice();
        if (api && !selected) {
            // The voices are still on their way: reading starts when they arrive.
            if (apiLoading) {
                playing = true;
                notify();
                apiLoading.then(() => { if (isCurrent(token, id) && playing && !run) speak(position); });
                return true;
            }
            fail(new Error(t('tts.voicesFailed')), token, id);
            return false;
        }
        const quiet = !api && Boolean(selected) && quietVoices.has(selected.name);
        let text = entry.text.slice(offset).trimEnd();
        // A quiet browser voice reads a sentence at a time. API batches can cross short blocks on this page.
        const lead = offset - (entry.text.lastIndexOf('\n', offset - 1) + 1);
        if (quiet) text = stretch(text, 320, lead);
        if (!text) return false;
        let batches, spoken;
        if (api) {
            const entries = collect(entry.section);
            const index = matchingEntry(entries, entry);
            batches = sectionBatches(index < 0 ? [] : entries.slice(index + 1), { entry, offset }, selected.name, streak++);
            spoken = batches.next().value;
        } else spoken = speakable(text);
        const chosenSpeed = Number.parseFloat(speedSelect?.value);
        const speed = Number.isFinite(chosenSpeed) && chosenSpeed > 0 ? chosenSpeed : 1;
        const engine = api ? cloud : synthesis;
        const utterance = api ? { text: spoken.text, voice: selected } : new view.SpeechSynthesisUtterance(spoken.text);
        utterance.rate = voiceSpeed(selected).rate(speed);
        if (!api && selected) {
            utterance.voice = selected;
            utterance.lang = selected.lang;
        } else if (!api) utterance.lang = 'tr-TR';
        const identity = { utterance, entry, offset, token, id, engine, buffering: api };
        run = identity;
        playing = true;
        const live = () => run === identity && isCurrent(token, id) && validPosition();
        let boundaries = false, started = 0, held = 0, timer = null, check = null;
        const stopTimers = () => { view.clearInterval(timer); view.clearTimeout(check); timer = check = null; };
        // Without boundary events the highlight is moved by time: the words the measured pace has reached by now.
        const follow = () => {
            if (!live() || !playing) return stopTimers();
            if (synthesis.paused) { held += 150; return; }
            const reached = spoken.map[Math.min(spoken.text.length - 1, Math.floor((Date.now() - started - held) / 1000 * pace * speed))];
            if (wordAt(entry, offset + reached).start !== current?.offset) setPosition(entry, offset + reached);
        };
        const buffering = value => {
            if (!live() || identity.buffering === value) return;
            identity.buffering = value;
            notify();
        };
        if (api) utterance.onbuffering = buffering;
        utterance.onstart = () => {
            if (api) buffering(false);
            started = Date.now();
            if (!selected || api || talkingVoices.has(selected.name)) return;
            if (quiet) timer = view.setInterval(follow, 150);
            else check = view.setTimeout(() => {
                if (boundaries || !live()) return;
                quietVoices.add(selected.name);
                timer = view.setInterval(follow, 150);
            }, 700);
        };
        utterance.onboundary = event => {
            if (selected && !boundaries) { boundaries = true; talkingVoices.add(selected.name); quietVoices.delete(selected.name); stopTimers(); }
            if (!live() || !playing || !Number.isInteger(event.charIndex) ||
                event.charIndex < 0 || event.charIndex >= spoken.text.length) return;
            if (api) {
                const span = spoken.spans.findLast(part => part.start <= event.charIndex);
                const index = span?.map[event.charIndex - span.start];
                if (index !== undefined) setPosition(span.entry, span.offset + index);
            } else setPosition(entry, offset + spoken.map[event.charIndex]);
        };
        utterance.onend = () => {
            stopTimers();
            if (!live()) return;
            run = null;
            // The pace of a quiet voice, from how long this stretch took.
            const seconds = (Date.now() - started - held) / 1000;
            if (selected && quietVoices.has(selected.name) && started && seconds > 1 && text.length > 20)
                pace = Math.min(30, Math.max(6, 0.7 * pace + 0.3 * text.length / seconds / speed));
            if (!playing) return;
            // The rest of a stretch cut at a sentence's end, then the next block.
            const last = spoken.end || { entry, offset: offset + text.length };
            const rest = last.entry.words.find(word => word.end > last.offset);
            if (rest) speak({ entry: last.entry, offset: Math.max(rest.start, last.offset) });
            else void move(last.entry, 1, token, id);
        };
        utterance.onerror = event => {
            stopTimers();
            if (!live()) return;
            // A voice the service has no audio for is marked and left: the stretch is read in the first voice that works.
            if (api && /NoAudioReceived/u.test(String(event.error)) && !brokenVoices.has(selected.name)) {
                brokenVoices.add(selected.name);
                loadVoices();
                if (voiceSelect.value !== 'api:' + selected.name) {
                    run = null;
                    speak({ entry, offset });
                    return;
                }
            }
            fail(event.error || event, token, id);
        };
        notify();
        if (!live() || !playing) return false;
        try {
            // cancel() clears the queue but does not reset the browser's paused flag.
            if (engine.paused) engine.resume();
            engine.speak(utterance);
            if (api) prepareNext(entry.section, batches, selected.name, utterance.rate);
        } catch (error) { fail(error, token, id); }
        return playing;
    }

    function firstPosition(entry) {
        for (const word of entry.words) {
            const range = wordRange(entry, word);
            if (range) return { entry, offset: word.start, range };
        }
        return null;
    }

    // A block that grew since it was read (text still coming in): its first word after what was read, or null.
    function grownTail(fresh, read) {
        const end = read.text.trimEnd().length;
        const word = fresh.text.length > end && fresh.words.find(candidate => candidate.start >= end);
        return word ? { entry: fresh, offset: word.start } : null;
    }

    function matchingEntry(entries, entry) {
        return entries.findIndex(candidate => candidate.block === entry.block &&
            candidate.pieces.some(piece => entry.pieces.some(previous => previous.node === piece.node)));
    }

    async function move(entry, direction, token, id) {
        const live = () => isCurrent(token, id) && playing;
        if (!live()) return;
        try {
            let entries = collect(entry.section);
            const index = matchingEntry(entries, entry);
            const tail = direction > 0 && index >= 0 && grownTail(entries[index], entry);
            if (tail) { speak(tail); return; }
            if (index >= 0 && entries[index + direction]) {
                speak(firstPosition(entries[index + direction]));
                return;
            }
            let section = entry.section;
            const visited = new Set([section]);
            while (live()) {
                const next = await nextSection?.(section, direction, live);
                if (!live()) return;
                // The section read grew (a page adding text as it comes, extension/): read on after what was read.
                if (next && direction > 0 && sectionOf(next) === entry.section) {
                    entries = collect(entry.section);
                    const at = matchingEntry(entries, entry);
                    const after = at >= 0 ? grownTail(entries[at], entry) || entries[at + 1] && firstPosition(entries[at + 1])
                        : entry.block.isConnected && entries.find(candidate => !entry.block.contains(candidate.block) &&
                            entry.block.compareDocumentPosition(candidate.block) & entry.block.DOCUMENT_POSITION_FOLLOWING);
                    if (after) { speak(after.entry ? after : firstPosition(after)); return; }
                    continue;
                }
                if (!next) {
                    if (direction < 0 && index === 0) speak(firstPosition(entries[0]));
                    else stop();
                    return;
                }
                section = sectionOf(next);
                if (!section || visited.has(section)) {
                    fail(new Error('Adjacent reader section did not advance.'), token, id);
                    return;
                }
                visited.add(section);
                entries = collect(section);
                if (!entries.length) continue; // Source image/empty pages have no prose to speak.
                const target = direction < 0 ? entries.at(-1) : entries[0];
                speak(firstPosition(target));
                return;
            }
        } catch (error) {
            if (live()) fail(error, token, id);
        }
    }

    function viewStart() {
        return fromRange(getStartWord(), collect(), true);
    }

    function start() {
        cancel();
        const state = context();
        if (!useApi() && (!synthesis || typeof view.SpeechSynthesisUtterance !== 'function') || !state.bookId) {
            stop();
            return false;
        }
        bookId = state.bookId;
        active = true;
        playing = false;
        following = true;
        current = null;
        clearHighlight();
        if (state.busy) {
            pending = 'start';
            notify();
            return false;
        }
        const position = viewStart();
        if (!position) { stop(); return false; }
        loadVoices(position.entry.root);
        return speak(position);
    }

    function navigation() {
        if (!active) return;
        cancel();
        playing = false;
        current = null;
        following = true;
        clearHighlight();
        notify();
    }

    // Play continues at the word speech paused on and brings it back into view when the
    // reader scrolled away. Only a lost position (an explicit navigation, another book)
    // starts again at the first word on screen.
    function resume() {
        if (context().busy) {
            pending = 'resume';
            return;
        }
        if (validPosition()) {
            following = true;
            if (run && run.engine.paused) {
                playing = true;
                run.engine.resume();
                notify();
                followPosition();
            } else {
                const position = current;
                cancel();
                speak(position);
            }
            return;
        }
        const position = viewStart();
        cancel();
        following = true;
        if (position) speak(position);
        else stop();
    }

    function togglePlayPause() {
        if (!active) return;
        if (context().bookId !== bookId) { stop(); return; }
        if (!playing) { resume(); return; }
        playing = false;
        pending = null;
        (run?.engine || (useApi() ? cloud : synthesis)).pause();
        notify();
    }

    async function step(direction) {
        if (!active || context().busy || context().bookId !== bookId) return;
        const position = validPosition() ? current : viewStart();
        cancel();
        if (!position) { stop(); return; }
        following = true;
        playing = true;
        notify();
        await move(position.entry, direction < 0 ? -1 : 1, generation, bookId);
    }

    function restart() {
        if (!active || context().bookId !== bookId) return;
        if (!playing) {
            // A changed voice/rate applies on Play, without starting a paused player.
            if (run) cancel();
            return;
        }
        if (context().busy) {
            cancel();
            playing = false;
            pending = 'restart';
            notify();
            return;
        }
        const position = validPosition() ? current : viewStart();
        cancel();
        if (position) speak(position);
        else stop();
    }

    function remap(range) {
        if (!active) return;
        if (context().bookId !== bookId) { stop(); return; }
        const wasPlaying = playing;
        cancel();
        playing = false;
        current = null;
        clearHighlight();
        const entries = collect();
        const position = (range && fromRange(range, entries, true)) || fromRange(getStartWord(), entries, true);
        if (!position) { stop(); return; }
        following = true;
        if (wasPlaying) speak(position);
        else {
            setPosition(position.entry, position.offset);
            notify();
        }
    }

    function layoutChanged() {
        if (!active) return;
        if (context().bookId !== bookId) { stop(); return; }
        if (context().busy) return;
        const action = pending;
        pending = null;
        if (action === 'start') { start(); return; }
        if (action === 'resume') { resume(); return; }
        if (action === 'restart') {
            const position = validPosition() ? current : viewStart();
            if (position) speak(position);
            else stop();
            return;
        }
        // Geometry may change, but a DOM-preserving reflow must never cancel or
        // recreate the live utterance, including when the player is paused.
        followPosition();
    }

    // An explicit choice belongs to its engine and page language. For a new language, prefer a fast native
    // API voice: multilingual synthesis can deliver less audio per second than the reader plays.
    function voiceKey(engine) {
        return `ttsVoice:${engine}:${pageLanguage || '-'}`;
    }
    function loadVoices(startRoot) {
        if (synthesis) voices = synthesis.getVoices();
        // Asked for once a book is open (the account is signed in by then); a failure is tried again after 30 s.
        if (cloud && cloudVoices && !apiVoices.length && !apiLoading && context().bookId && Date.now() - apiFailedAt > 30000) {
            apiLoading = cloudVoices().then(list => {
                apiVoices = Array.isArray(list) ? list : [];
                apiFailedAt = apiVoices.length ? 0 : Date.now();
            }, error => {
                apiFailedAt = Date.now();
                console.warn('TTS API voices unavailable:', error);
            }).finally(() => {
                apiLoading = null;
                loadVoices();
            });
        }
        const apiUnavailable = !cloud || (apiFailedAt > 0 && !apiVoices.length);
        if (engineSelect) {
            (engineSelect.closest('label') || engineSelect).hidden = !cloud;
            const option = engineSelect.querySelector('option[value="api"]');
            if (option) {
                option.disabled = apiUnavailable;
                option.textContent = t(apiUnavailable ? 'tts.engineApiOff' : 'tts.engineApi');
            }
            engineSelect.value = apiUnavailable || preference('ttsEngine') === 'browser' ? 'browser' : 'api';
        }
        if (!voiceSelect) return;
        const root = startRoot || current?.entry.root || sourceRoots()[0];
        const sample = readableSample(root);
        const declared = root?.closest?.('[lang]')?.getAttribute('lang') || '';
        pageLanguage = guessLanguage(sample, declared) || pageLanguage;
        const api = useApi();
        const list = api
            ? apiVoices.map(voice => ({ value: 'api:' + voice.name, lang: voice.locale, multilingual: /Multilingual/u.test(voice.name),
                broken: brokenVoices.has(voice.name),
                label: `${voice.name.split('-').slice(2).join('-').replace(/Neural$/u, '').replace(/Multilingual$/u, ` (${t('tts.multilingual')})`)} · ${languageName(voice.locale)}` +
                    (brokenVoices.has(voice.name) ? ` (${t('tts.broken')})` : '') }))
            : voices.map(voice => ({ value: voice.name, lang: voice.lang, multilingual: /multilingual/iu.test(voice.name),
                label: voice.name.replace('Microsoft ', '').replace('Online (Natural) - ', '🤖 ') }));
        if (!list.length) return;
        const ofPage = entry => Boolean(pageLanguage) && entry.lang.toLowerCase().split(/[-_]/u)[0] === pageLanguage;
        // The page's language first, then American English (the multilingual voices' own), then by language.
        const rank = entry => ofPage(entry) ? 0 : /^en-US$/iu.test(entry.lang) ? 1 : 2;
        const byLanguage = (a, b) => rank(a) - rank(b) || a.lang.localeCompare(b.lang) || a.label.localeCompare(b.label);
        const multilingual = [t('tts.multilingualGroup'), list.filter(entry => entry.multilingual).sort(byLanguage)];
        const native = [pageLanguage ? t('tts.pageLanguageNamed', { language: languageName(pageLanguage) }) : t('tts.pageLanguage'),
            list.filter(entry => !entry.multilingual && ofPage(entry))
                .sort((a, b) => Number(/^en-US$/iu.test(b.lang)) - Number(/^en-US$/iu.test(a.lang)) ||
                    Number(/natural|neural/iu.test(b.label)) - Number(/natural|neural/iu.test(a.label)) || a.label.localeCompare(b.label))];
        const groups = [
            ...(api ? [native, multilingual] : [multilingual, native]),
            [t('tts.otherLanguages'), list.filter(entry => !entry.multilingual && !ofPage(entry)).sort(byLanguage)]
        ];
        const previous = voiceSelect.value;
        const fragment = document.createDocumentFragment();
        for (const [label, entries] of groups) {
            if (!entries.length) continue;
            const group = document.createElement('optgroup');
            group.label = label;
            for (const entry of entries) {
                const option = document.createElement('option');
                option.value = entry.value;
                option.textContent = entry.label;
                option.disabled = Boolean(entry.broken);
                group.appendChild(option);
            }
            fragment.appendChild(group);
        }
        voiceSelect.replaceChildren(fragment);
        const engine = api ? 'api' : 'browser';
        const ordered = groups.flatMap(([, entries]) => entries).filter(entry => !entry.broken);
        const chosen = [preference(voiceKey(engine)), ...(api ? [] : [preference('ttsVoice'), previous])]
            .find(value => value && ordered.some(entry => entry.value === value));
        voiceSelect.value = chosen || ordered[0]?.value || '';
        limitSpeeds();
    }

    // Only the speeds the chosen voice reaches are offered; the speed chosen comes back with a voice that reaches it.
    function limitSpeeds() {
        if (!speedSelect) return;
        const { max } = voiceSpeed(selectedVoice());
        const wanted = Math.min(Number(preference('ttsSpeed')) || Number(speedSelect.value) || 1, max);
        let value = null;
        for (const option of speedSelect.options) {
            option.hidden = option.disabled = Number(option.value) > max;
            if (Number(option.value) <= wanted) value = option.value;   // the options go up
        }
        if (value) speedSelect.value = value;
    }

    function handleScroll(event) {
        if (!active || !validPosition() || revealing || context().busy) return;
        let target = event.target;
        if (target === document || target === document.documentElement || target === document.body || target === view) target = view;
        if (target !== view && (!target?.contains || (!content.contains(target) && !target.contains(content)))) return;
        const expected = ownScrolls.get(target);
        const actual = scrollPosition(target);
        if (expected && Math.abs(expected.left - actual.left) <= 1 && Math.abs(expected.top - actual.top) <= 1) return;
        ownScrolls.delete(target);
        following = onScreen();
    }
    document.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    view.addEventListener('scroll', handleScroll, { passive: true });

    content.addEventListener('pointerdown', event => {
        pointer = active && event.button === 0 && !event.target.closest(clickExcludedSelector)
            ? { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false } : null;
    });
    content.addEventListener('pointermove', event => {
        if (pointer?.id === event.pointerId && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 5) pointer.moved = true;
    });
    content.addEventListener('pointercancel', () => { pointer = null; });
    content.addEventListener('click', event => {
        const gesture = pointer;
        pointer = null;
        if (!active || context().busy || context().bookId !== bookId || event.button !== 0 ||
            event.detail !== 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
            gesture?.moved || event.target.closest(clickExcludedSelector)) return;
        const selection = view.getSelection();
        if (selection && !selection.isCollapsed) return;
        const caret = caretFromPoint(document, event.clientX, event.clientY);
        let range = null;
        if (caret) {
            range = document.createRange();
            range.setStart(caret.node, caret.offset);
            range.collapse(true);
        }
        const position = fromRange(range, collect());
        if (!position) return;
        event.stopPropagation();
        cancel();
        following = true;
        speak(position);
    });

    const savedSpeed = preference('ttsSpeed');
    if (savedSpeed && speedSelect) speedSelect.value = savedSpeed;
    speedSelect?.addEventListener('change', () => {
        savePreference('ttsSpeed', speedSelect.value);
        restart();
    });
    voiceSelect?.addEventListener('change', () => {
        savePreference(voiceKey(useApi() ? 'api' : 'browser'), voiceSelect.value);
        limitSpeeds();
        restart();
    });
    if (engineSelect) {
        engineSelect.addEventListener('change', () => {
            savePreference('ttsEngine', engineSelect.value);
            loadVoices();
            restart();
        });
    }
    synthesis?.addEventListener('voiceschanged', () => loadVoices());
    onLocaleChange(() => loadVoices());
    loadVoices();

    return {
        get active() { return active; },
        get playing() { return playing; },
        range: () => validPosition() ? current.range : null,
        section: () => validPosition() ? current.entry.section : null,
        start, stop, togglePlayPause, step, restart, navigation, layoutChanged, remap, loadVoices
    };
}
