// Kitapta ara: the contents panel's search through the whole book, as in a PDF viewer or Notepad. Every
// section's text (an EPUB chapter, the HTML book, a PDF page) is searched with case, accents, ligatures,
// curly quotes and line breaks folded away. Matches on screen are CSS highlights: the reader's text nodes
// (reading positions, the bookmark, Edge Read Aloud) are never touched.
import { live as liveText, onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { readerText, readerTextRange } from './reader-link-history.js';

const MAX_HITS = 5000;
const MAX_LISTED = 500;
const PREFETCH = 4;
const CONTEXT = 24;

const PUNCTUATION = new Map([
    ...[...'‘’‚‛ʼ′'].map(char => [char, "'"]), ...[...'“”„‟″'].map(char => [char, '"']),
    ...[...'‐‑‒–—―'].map(char => [char, '-']), ['ı', 'i'], ['ς', 'σ']
]);
// Soft hyphens, zero-width characters and the Arabic tatweel are no letters.
const IGNORED = /^[­​-‍⁠﻿ـ]$/;
// Accents and vowel points a reader leaves out when typing (Latin, Greek, Cyrillic, Hebrew, Arabic);
// the vowel signs of Indic scripts and Japanese voicing marks change the letter and stay.
const MARKS = /[̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-֑︯-ׇֽֿׁׂׅׄؐ-ًؚ-ٰٟۖ-ۜ۟-۪ۤۧۨ-ۭ]/g;
const folds = new Map();

function foldChar(char) {
    let folded = folds.get(char);
    if (folded !== undefined) return folded;
    const code = char.codePointAt(0);
    if (PUNCTUATION.has(char)) folded = PUNCTUATION.get(char);
    else if (IGNORED.test(char)) folded = '';
    else {
        // Latin, Greek and Cyrillic letters lose their accents (İ, ş, é); other scripts only their
        // compatibility forms (ﬁ, Ａ, ⼈), so が and か stay apart.
        const latin = code < 0x530 || (code >= 0x1e00 && code < 0x2000);
        folded = char.normalize(latin ? 'NFKD' : 'NFKC').replace(MARKS, '').toLowerCase();
    }
    folds.set(char, folded);
    return folded;
}

// Chinese and Japanese lines join without spaces: a line break between two of their characters is none.
function wide(code) {
    return (code >= 0x2e80 && code <= 0x2fdf) || (code >= 0x3001 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x9fff) ||
        (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff01 && code <= 0xff60) || (code >= 0x20000 && code <= 0x3134f);
}

/** The text as search compares it; map[i] is the source offset of the folded text's code unit i. */
export function foldText(source) {
    let text = '';
    const map = [];
    let space = -1;
    let wideBefore = false;
    for (let index = 0; index < source.length;) {
        const code = source.codePointAt(index);
        const size = code > 0xffff ? 2 : 1;
        const char = size === 2 ? source.slice(index, index + 2) : source[index];
        if (/\s/.test(char)) {
            if (text && space < 0) space = index;
        } else {
            const part = foldChar(char);
            if (part) {
                const isWide = wide(code);
                if (space >= 0 && !(wideBefore && isWide)) {
                    text += ' ';
                    map.push(space);
                }
                space = -1;
                text += part;
                for (let unit = 0; unit < part.length; unit++) map.push(index);
                wideBefore = isWide;
            }
        }
        index += size;
    }
    return { text, map };
}

export function foldQuery(query) {
    return foldText(String(query ?? '').trim()).text;
}

// A single letter finds too much to read; one Chinese or Japanese character is a word.
function tooShort(query) {
    return query.length < 2 && !wide(query.codePointAt(0));
}

/** Matches of a folded query in folded text: source offsets and the folded text around each. */
function foldedMatches(source, folded, query, limit = MAX_HITS) {
    const matches = [];
    if (!query) return matches;
    for (let at = folded.text.indexOf(query); at >= 0 && matches.length < limit; at = folded.text.indexOf(query, at + query.length)) {
        const last = folded.map[at + query.length - 1];
        matches.push({
            start: folded.map[at], end: last + (source.codePointAt(last) > 0xffff ? 2 : 1),
            before: folded.text.slice(Math.max(0, at - CONTEXT), at), after: folded.text.slice(at + query.length, at + query.length + CONTEXT)
        });
    }
    return matches;
}

export function searchText(source, query) {
    return foldedMatches(source, foldText(source), query);
}

function commonPrefix(a, b) {
    let length = 0;
    while (length < a.length && length < b.length && a[length] === b[length]) length++;
    return length;
}

function commonSuffix(a, b) {
    let length = 0;
    while (length < a.length && length < b.length && a[a.length - 1 - length] === b[b.length - 1 - length]) length++;
    return length;
}

/** The mounted text's match for a hit found in the section's searched text: the same surroundings, else the
 *  same count. A PDF page is searched in PDF.js's text items but shown in the reader's own layout. */
export function matchingOccurrence(matches, hit) {
    let best = -1;
    let bestScore = -1;
    matches.forEach((match, occurrence) => {
        const score = commonSuffix(match.before, hit.before) + commonPrefix(match.after, hit.after);
        if (score > bestScore || (score === bestScore && Math.abs(occurrence - hit.occurrence) < Math.abs(best - hit.occurrence))) {
            best = occurrence;
            bestScore = score;
        }
    });
    return best;
}

/** A PDF page's text from PDF.js text items; a word hyphenated at a line end is one word. */
export function pdfSearchText(items) {
    let text = '';
    for (const item of items) {
        if (typeof item.str !== 'string') continue;
        text += item.str;
        if (item.hasEOL) text += '\n';
    }
    return text.replace(/(\p{L})[-­]\n(?=\p{Ll})/gu, '$1');
}

export function excerpt(source, start, end) {
    const clean = text => text.replace(/\s+/g, ' ');
    let before = clean(source.slice(Math.max(0, start - 90), start)).trimStart();
    let after = clean(source.slice(end, end + 140)).trimEnd();
    if (before.length > 55) before = '…' + before.slice(-55).replace(/^\S*\s(?=\S)/, '');
    else if (start > 90) before = '…' + before;
    if (after.length > 85) after = after.slice(0, 85).replace(/\s\S*$/, '') + '…';
    return { before, match: clean(source.slice(start, end)), after };
}

/** A section's hits for a folded query, with the excerpts the result list shows (the browser and the server). */
export function sectionHits({ source, folded }, query, section, limit = MAX_HITS) {
    return foldedMatches(source, folded, query, limit).map((match, occurrence) =>
        ({ ...match, section, occurrence, excerpt: excerpt(source, match.start, match.end) }));
}

/** Whether a folded query is long enough to search: one letter finds too much, one CJK character is a word. */
export function searchable(query) {
    return !!query && !tooShort(query);
}

export const SEARCH_LIMIT = MAX_HITS;

/**
 * The search box over the contents list, its results and the find bar over the page.
 * remote(): null, or search(query, signal) for a book a server searches (Local/VPS): an async iterable of
 * { total, scanned, hits } and { done: { withText, capped } } (local/book-search.js), so the book is not downloaded;
 * otherwise the browser reads every section: sections(): how many sections the book has; sectionText(index, signal): a section's text;
 * label(index): where a section is ("Sayfa 12", a chapter title); unit(count): '12 sayfa' | '12 bölüm';
 * emptyText(): what to say when no section has text; roots(): the mounted sections' text roots
 * [{ index, root }]; position(): { section, char | null } of the reading place;
 * reveal(hit, remember): shows the hit (remember: the search's first jump keeps the way back) and
 * returns its occurrence among the mounted text's matches (locate), or null;
 * openPanel(), closePanel().
 */
export function createBookSearch({ input, clearButton, status, results, contents, bar, barQuery, barCount,
    previousButton, nextButton, listButton, closeButton, remote, sections, sectionText, label, unit, emptyText, roots,
    position, reveal, openPanel, closePanel }) {
    const view = input.ownerDocument.defaultView;
    let typed = '';
    let query = '';
    let short = false;
    let hits = [];
    let scan = null;
    let current = -1;
    let live = null;
    let first = true;
    let waiting = null;
    let request = 0;
    let navigation = Promise.resolve();
    let typing = null;
    let notice = '';
    let noticeTimer = null;
    let frame = null;
    let generation = 0;
    // Folded texts per section, kept while the book is open: a new query does not read the book again.
    const texts = new Map();
    const liveTexts = new WeakMap();

    function liveMatches(root) {
        const source = readerText(root);
        const known = liveTexts.get(root);
        if (known?.source === source && known.query === query) return known.matches;
        const matches = foldedMatches(source, foldText(source), query);
        liveTexts.set(root, { source, query, matches });
        return matches;
    }

    // Words drawn by the source page (a PDF's picture under transparent text) keep only a tint.
    function inkless(range) {
        const color = view.getComputedStyle(range.startContainer.parentElement).color;
        return color === 'transparent' || /^rgba\(.*,\s*0\)$/.test(color);
    }

    function refresh() {
        if (frame) return;
        frame = view.requestAnimationFrame(() => {
            frame = null;
            if (!view.CSS?.highlights || !view.Highlight) return;
            const groups = { 'reader-search': [], 'reader-search-hidden': [], 'reader-search-current': [], 'reader-search-current-hidden': [] };
            if (query) {
                for (const { index, root } of roots()) {
                    liveMatches(root).forEach((match, occurrence) => {
                        const range = readerTextRange(root, match.start, match.end - match.start);
                        if (!range) return;
                        const name = live?.section === index && live.occurrence === occurrence ? 'reader-search-current' : 'reader-search';
                        groups[name + (inkless(range) ? '-hidden' : '')].push(range);
                    });
                }
            }
            for (const [name, ranges] of Object.entries(groups)) {
                if (!ranges.length) {
                    view.CSS.highlights.delete(name);
                    continue;
                }
                const highlight = new view.Highlight(...ranges);
                highlight.priority = name.startsWith('reader-search-current') ? 3 : 2;
                view.CSS.highlights.set(name, highlight);
            }
        });
    }


    function statusText() {
        if (short) return t('server.twoLetters');
        if (!query || !scan) return '';
        const found = scan.capped ? t('bookSearch.foundMore', { found: hits.length }) : t('bookSearch.found', { count: hits.length });
        if (!scan.done) return t('bookSearch.searchingIn', { place: scan.scanned + '/' + unit(scan.total) }) + (hits.length ? ' · ' + found : '');
        if (scan.error) return t('bookSearch.failed', { error: scan.error.message });
        let text = hits.length ? found + ' · ' + unit(scan.sections) : scan.withText ? t('bookSearch.noResults') : emptyText();
        if (scan.failed) text += ' · ' + t('bookSearch.unread', { place: unit(scan.failed) });
        if (hits.length > MAX_LISTED) text += ' · ' + t('bookSearch.firstListed', { listed: MAX_LISTED });
        return text;
    }

    function countText() {
        if (!hits.length) return t(scan?.done ? 'bookSearch.none' : 'bookSearch.searching');
        const total = hits.length + (scan?.capped ? '+' : scan?.done ? '' : '…');
        return (current >= 0 ? current + 1 + ' / ' : '') + total + (notice ? ' · ' + notice : '');
    }

    function update() {
        clearButton.hidden = !input.value;
        const searching = !!typed;
        contents.hidden = searching;
        results.hidden = !searching;
        status.hidden = !searching;
        status.textContent = statusText();
        bar.hidden = !query;
        barQuery.textContent = typed;
        // The step buttons stay enabled: Enter gives ↓ the focus before the first hit arrives, and a step then waits for it.
        barCount.textContent = query ? countText() : '';
    }

    function listHits(from) {
        const document = input.ownerDocument;
        for (let index = from; index < Math.min(hits.length, MAX_LISTED); index++) {
            const hit = hits[index];
            const item = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'book-search-hit';
            button.dataset.hit = String(index);
            const place = label(hit.section);
            if (place) {
                const heading = document.createElement('span');
                heading.className = 'book-search-place';
                liveText(heading, 'textContent', () => label(hit.section));
                button.append(heading);
            }
            const text = document.createElement('span');
            text.className = 'book-search-excerpt';
            const mark = document.createElement('mark');
            mark.textContent = hit.excerpt.match;
            text.append(hit.excerpt.before, mark, hit.excerpt.after);
            button.append(text);
            item.append(button);
            results.append(item);
        }
    }

    function markCurrent(scroll = false) {
        for (const button of results.querySelectorAll('.book-search-hit[aria-current]')) button.removeAttribute('aria-current');
        const button = results.querySelector(`.book-search-hit[data-hit="${current}"]`);
        if (!button) return;
        button.setAttribute('aria-current', 'true');
        if (scroll) button.scrollIntoView({ block: 'nearest' });
    }

    async function scanBook(job) {
        const { signal } = job.controller;
        const search = remote?.();
        if (search) {
            // The server searches its copy of the book; only the hits arrive.
            for await (const event of search(typed, signal)) {
                if (signal.aborted) return;
                if (Number.isSafeInteger(event.total)) job.total = event.total;
                if (Number.isSafeInteger(event.scanned)) job.scanned = event.scanned;
                if (event.hits?.length) {
                    const from = hits.length;
                    hits.push(...event.hits);
                    job.sections += new Set(event.hits.map(hit => hit.section)).size;
                    listHits(from);
                }
                if (event.done) Object.assign(job, { withText: event.done.withText, capped: !!event.done.capped });
                if (!resume(waiting)) update();
            }
            return;
        }
        const loading = new Map();
        const load = index => {
            if (!loading.has(index)) {
                const known = texts.get(index);
                const made = generation;
                loading.set(index, known ? Promise.resolve(known) : Promise.resolve().then(() => sectionText(index, signal)).then(source => {
                    const text = { source: source || '', folded: foldText(source || '') };
                    if (made === generation) texts.set(index, text);
                    return text;
                }));
                loading.get(index).catch(() => {});
            }
            return loading.get(index);
        };
        for (let index = 0; index < job.total; index++) {
            for (let ahead = index; ahead < Math.min(job.total, index + PREFETCH); ahead++) load(ahead);
            let text = null;
            try {
                text = await load(index);
            } catch (error) {
                if (signal.aborted) return;
                console.warn('Arama: bölüm okunamadı', index, error);
                job.failed++;
            }
            loading.delete(index);
            if (signal.aborted) return;
            job.scanned = index + 1;
            let found = 0;
            if (text) {
                if (text.folded.text) job.withText++;
                const matches = sectionHits(text, query, index, MAX_HITS - hits.length);
                found = matches.length;
                if (found) {
                    job.sections++;
                    const from = hits.length;
                    hits.push(...matches);
                    listHits(from);
                }
                if (hits.length >= MAX_HITS) {
                    job.capped = true;
                    break;
                }
            }
            if (!resume(waiting) && (found || index % 8 === 7)) update();
            // Texts read before: let typing and painting go on.
            if (index % 16 === 15) await new Promise(resolve => setTimeout(resolve));
        }
    }

    // A step asked for before its hit was found goes on once it is.
    function resume(direction) {
        if (direction === null) return false;
        const target = nextIndex(direction);
        if (!target) return false;
        waiting = null;
        void go(target.index, target.wrapped);
        return true;
    }

    function stop() {
        clearTimeout(typing);
        scan?.controller.abort();
        scan = null;
        hits = [];
        current = -1;
        live = null;
        waiting = null;
        request++;
        notice = '';
        results.replaceChildren();
    }

    function start(text, { force = false } = {}) {
        clearTimeout(typing);
        const next = text.trim();
        if (next === typed && !force) return;
        stop();
        typed = next;
        const folded = foldQuery(next);
        short = !!folded && tooShort(folded);
        query = short ? '' : folded;
        first = true;
        if (query) {
            const controller = new AbortController();
            const job = { controller, total: sections(), scanned: 0, failed: 0, withText: 0, sections: 0, done: false };
            scan = job;
            void scanBook(job).catch(error => {
                if (!controller.signal.aborted) job.error = error;
            }).finally(() => {
                if (scan !== job) return;
                job.done = true;
                if (!resume(waiting)) waiting = null;
                update();
            });
        }
        update();
        refresh();
    }

    function nextIndex(direction) {
        if (!hits.length) return null;
        const done = !scan || scan.done;
        if (current >= 0) {
            const next = current + direction;
            if (next >= 0 && next < hits.length) return { index: next };
            if (!done) return null;
            return { index: next < 0 ? hits.length - 1 : 0, wrapped: true };
        }
        // From the reading place (a PDF page has no comparable character): sections are searched in order,
        // so the first hit after here is final as soon as it is found.
        const here = position() || { section: 0, char: null };
        const after = hit => hit.section > here.section || (hit.section === here.section && (here.char === null || hit.start >= here.char));
        if (direction > 0) {
            const index = hits.findIndex(after);
            if (index >= 0) return { index };
            return done ? { index: 0, wrapped: true } : null;
        }
        // The last hit before here is known once the scan passed here.
        if (!done && scan.scanned <= here.section) return null;
        const index = hits.findLastIndex(hit => !after(hit));
        if (index >= 0) return { index };
        return done ? { index: hits.length - 1, wrapped: true } : null;
    }

    function step(direction) {
        if (input.value.trim() !== typed) start(input.value);
        if (!query) {
            openPanel();
            input.focus();
            input.select();
            return;
        }
        const target = nextIndex(direction);
        if (target) void go(target.index, target.wrapped);
        else if (scan && !scan.done) waiting = direction;
        update();
    }

    function go(index, wrapped = false) {
        const hit = hits[index];
        if (!hit) return;
        current = index;
        live = null;
        clearTimeout(noticeTimer);
        notice = wrapped ? (t(index === 0 ? 'bookSearch.fromStart' : 'bookSearch.fromEnd')) : '';
        if (notice) noticeTimer = setTimeout(() => { notice = ''; update(); }, 2500);
        markCurrent();
        update();
        refresh();
        const token = ++request;
        navigation = navigation.then(async () => {
            if (token !== request) return;
            const remember = first;
            first = false;
            const occurrence = await reveal(hit, remember);
            if (token !== request) return;
            live = Number.isInteger(occurrence) && occurrence >= 0 ? { section: hit.section, occurrence } : null;
            refresh();
        }).catch(error => console.warn('Arama sonucu gösterilemedi:', error));
        return navigation;
    }

    function close() {
        input.value = '';
        start('');
    }

    input.addEventListener('input', () => {
        clearTimeout(typing);
        clearButton.hidden = !input.value;
        typing = setTimeout(() => start(input.value), 250);
    });
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            start(input.value);
            if (!query) return;
            // Notepad's way: Enter finds the next match from here; the find bar's buttons go on.
            closePanel();
            nextButton.focus({ preventScroll: true });
            step(event.shiftKey ? -1 : 1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closePanel();
        }
    });
    clearButton.addEventListener('click', () => {
        close();
        input.focus();
    });
    results.addEventListener('click', event => {
        const button = event.target.closest('.book-search-hit');
        if (!button) return;
        closePanel();
        nextButton.focus({ preventScroll: true });
        void go(Number(button.dataset.hit));
    });
    previousButton.addEventListener('click', () => step(-1));
    nextButton.addEventListener('click', () => step(1));
    listButton.addEventListener('click', () => {
        openPanel();
        markCurrent(true);
    });
    closeButton.addEventListener('click', close);
    onLocaleChange(update);

    return {
        get active() { return !!query; },
        refresh,
        step,
        close,
        /** Ctrl+F: the box, with its text selected. */
        focus() {
            openPanel();
            input.focus({ preventScroll: true });
            input.select();
        },
        panelOpened: () => markCurrent(true),
        /** The mounted text's occurrence of a hit (see matchingOccurrence), or null. */
        locate(root, hit) {
            const matches = liveMatches(root);
            const occurrence = matchingOccurrence(matches, hit);
            return occurrence < 0 ? null : { ...matches[occurrence], occurrence };
        },
        /** The book's text changed (a PDF written again): read it again. */
        invalidate() {
            generation++;
            texts.clear();
            if (query) start(typed, { force: true });
        },
        /** The book closed. */
        reset() {
            generation++;
            texts.clear();
            close();
        }
    };
}
