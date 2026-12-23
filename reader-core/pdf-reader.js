import {
    blankRows, bboxUnion, bboxArea, bboxOverlaps, bboxCentre, pointInBbox,
    yOverlapShare, median, groupVisualRows, pageHref,
    CAPTION_LINE, JP_SCRIPT, JP_CHAR, KANA_ONLY
} from './pdf-layout-core.mjs';
import { replaceMathWithLatex } from './pdf-math.js';

const wordsBox = list => bboxUnion(list.map(w => w.bbox));
const rubyLetter = ch => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々〆ヶ0-9０-９]/u.test(ch);
const RUBY_BASE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー0-9０-９]/u;
const JP_CHAR_GAP = new RegExp(`(?<=${JP_CHAR.source})\\s+(?=${JP_CHAR.source})`, 'gu');

const place = (element, box, { width, height }, sized = true) => {
    element.style.left = (box.x0 / width * 100).toFixed(3) + '%';
    element.style.top = (box.y0 / height * 100).toFixed(3) + '%';
    if (sized) {
        element.style.width = ((box.x1 - box.x0) / width * 100).toFixed(3) + '%';
        element.style.height = ((box.y1 - box.y0) / height * 100).toFixed(3) + '%';
    }
};

/** A selection over placed words copies with their spaces and line breaks (a browser's copy drops the text nodes
 * between absolutely placed words: "0%20%40%"), each row indented as far as it stands right of the leftmost row
 * copied (a code listing's indentation; a column further right than a third of the page is a column, not an indent).
 * A column of sequential listing line numbers at the left edge is left out so copied code can run directly.
 * A formula copies as its LaTeX. */
function copyPlaced(event, targetDocument, pageWidth) {
    const selection = targetDocument.defaultView?.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
    const fragment = selection.getRangeAt(0).cloneContents();
    replaceMathWithLatex(fragment, targetDocument);
    for (const equation of fragment.querySelectorAll('.pdf-equation')) equation.before('\n'), equation.append('\n');
    // (A table's cells apart by tabs, its rows one a line: pasted into a sheet, they stay cells.)
    for (const line of fragment.querySelectorAll('.pdf-plain-cell-line + .pdf-plain-cell-line')) line.before(' ');
    for (const cell of fragment.querySelectorAll('td + td')) cell.before('\t');
    for (const row of fragment.querySelectorAll('tr')) row.append('\n');
    for (const table of fragment.querySelectorAll('.pdf-plain-table')) table.before('\n');
    const rows = [{ text: '', words: [] }];
    const walk = node => {
        if (node.className === 'pdf-plain-probe' || node.nodeName === 'RT') return;   // (furigana: out of the copy)
        if (node.nodeType === 3) {
            const [first, ...rest] = node.textContent.split('\n');
            rows[rows.length - 1].text += first;
            for (const part of rest) rows.push({ text: part, words: [] });
            return;
        }
        const row = rows[rows.length - 1];
        if (node.dataset?.x0) row.words.push({ text: node.textContent.trim(), x: Number(node.dataset.x0), em: Number(node.dataset.size), lead: !row.text.trim() });
        for (const child of node.childNodes) walk(child);
    };
    walk(fragment);
    const minX = Math.min(...rows.flatMap(row => row.words.map(w => w.x)));
    const numbered = rows.filter(row => row.words[0]?.lead && /^\d{1,4}$/u.test(row.words[0].text) && row.words[0].x - minX <= 3 * row.words[0].em);
    if (numbered.length >= 3 && numbered.every((row, k) => !k || Number(row.words[0].text) === Number(numbered[k - 1].words[0].text) + 1)) {
        for (const row of numbered) { row.words.shift(); row.text = row.text.replace(/^\s*\d{1,4}[ \t]*/u, ''); }
    }
    for (const row of rows) if (row.words[0]) Object.assign(row, { x: row.words[0].x, em: row.words[0].em });
    const placed = rows.filter(row => row.x !== undefined && row.text.trim());
    const left = Math.min(...placed.map(row => row.x));
    const text = rows.map(row => {
        const indent = row.x === undefined || !row.em ? 0 : Math.round((row.x - left) / (0.55 * row.em));
        return (indent > 0 && indent <= 40 && row.x - left < pageWidth / 3 ? ' '.repeat(indent) : '') + row.text.trim();
    }).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
}

// Placed words, as [span, width share of their container, characters, natural width share, vertical, angle]: each is
// stretched or narrowed to its source width (the reader's font is not the source's); a word much narrower than its
// source is letter-spaced instead; a word set at an angle turns about its corner. Widths are all read before any is
// written: one layout pass.
const naturalWidths = (spans, width) => spans.map(([span, , , base, vertical]) => base ? base * width : vertical ? span.offsetHeight : span.offsetWidth);
function fitWords(spans, natural, width) {
    spans.forEach((entry, k) => {
        const [span, share, count, , vertical, angle] = entry;
        const w = natural[k];
        if (!w) return;
        entry[3] ||= w / width;
        const turn = angle ? `rotate(${angle}deg) ` : '';
        if (count > 1 && share * width > 1.45 * w) {
            span.style.letterSpacing = ((share - entry[3]) / (count - 1) * 100).toFixed(3) + 'cqw';
            span.style.transform = turn.trim();
        } else {
            span.style.letterSpacing = '';
            span.style.transform = `${turn}${vertical ? 'scaleY' : 'scaleX'}(${Math.min(2, Math.max(0.4, share * width / w)).toFixed(3)})`;
        }
    });
}
/** Where a placed word's span starts (its top left as its text runs) and how long it is along its text. */
const wordStart = word => word.angle === undefined ? { x: word.bbox.x0, y: word.bbox.y0 } : word.corner;

/** A word's text: two or three digits down a column stand across one cell (縦中横), as Japanese sets them. */
function wordContent(span, word, targetDocument) {
    if (!word.vertical || !/(?<!\d)\d{2,3}(?!\d)/u.test(word.text)) { span.textContent = word.text; return; }
    for (const part of word.text.split(/((?<!\d)\d{2,3}(?!\d))/u)) {
        if (!/^\d{2,3}$/u.test(part)) { if (part) span.append(part); continue; }
        const across = targetDocument.createElement('span');
        across.className = 'pdf-placed-across';
        across.textContent = part;
        span.append(across);
    }
}

// Words the text keeps apart whose boxes touch (italic letters lean into the next word's columns) keep a space's
// width between them: the reader's upright letters would run them together.
function shrunkWordWidth(word, next, checkRow = true) {
    const room = next?.before === ' ' && (!checkRow || Math.abs(next.bbox.y1 - word.bbox.y1) < 0.5 * word.size)
        ? next.bbox.x0 - word.bbox.x1 : Infinity;
    return word.bbox.x1 - word.bbox.x0 - Math.max(0, Math.min(0.25 * word.size - room, 0.3 * (word.bbox.x1 - word.bbox.x0)));
}

function appendPlacedWord(container, word, next, { origin, frameSize, containerWidth, separator, look, targetDocument }) {
    const span = targetDocument.createElement('span');
    span.className = 'pdf-placed-word';
    span.dataset.x0 = word.bbox.x0.toFixed(1);   // (for copying a row's indentation)
    span.dataset.size = word.size;
    const start = wordStart(word);
    place(span, { x0: start.x - origin.x0, y0: start.y - origin.y0 }, frameSize, false);
    span.style.fontSize = (word.size / containerWidth * 100).toFixed(3) + 'cqw';
    const { art, color, hidden } = look;
    if (art) span.classList.add('pdf-placed-art');
    else if (color) span.style.color = color;
    if (hidden) span.setAttribute('aria-hidden', 'true');
    if (word.fontStyle) span.style.fontStyle = word.fontStyle;
    if (word.fontWeight) span.style.fontWeight = String(word.fontWeight);
    if (word.vertical) span.classList.add('pdf-placed-vertical');
    wordContent(span, word, targetDocument);
    addSeparator(span, separator, targetDocument);
    container.appendChild(span);
    const width = word.vertical ? word.bbox.y1 - word.bbox.y0 : word.angle !== undefined ? word.length
        : shrunkWordWidth(word, next, true);
    return [span, width / containerWidth, Array.from(word.text).length, 0, Boolean(word.vertical), word.angle];
}

/** Words standing in a window on the source (`frame`, in the words' units; the window is `container-type: inline-size`)
 * where the source sets them, each fitted to its source width. `look(word)`: { art } (unseen over its own drawing),
 * { color }, { hidden } (selected and copied, not read: a scale's numbers). */
function windowWords(box, words, frame, targetDocument, look) {
    const { x0, y0 } = frame, w = frame.x1 - frame.x0, h = frame.y1 - frame.y0;
    const origin = { x0, y0 }, frameSize = { width: w, height: h };
    const spans = words.map((word, k, list) => {
        const next = list[k + 1];
        return appendPlacedWord(box, word, next, {
            origin, frameSize, containerWidth: w,
            separator: next ? next.before || '' : '\n',
            look: look(word), targetDocument
        });
    });
    if (typeof ResizeObserver === 'function' && spans.length) {
        box.observer = new ResizeObserver(() => { if (box.clientWidth) fitWords(spans, naturalWidths(spans, box.clientWidth), box.clientWidth); });
        box.observer.observe(box);
    }
}

/** Appends a zero-size separator (' ' or '\n') inside a word span so no loose text nodes sit at (0, 0) of a positioned
 * container where browser drag hit-testing would snap the selection back to the top of the page or start of the row. */
function addSeparator(span, text, targetDocument) {
    if (!text) return;
    const sep = targetDocument.createElement('span');
    sep.className = 'pdf-word-sep';
    sep.textContent = text;
    span.appendChild(sep);
}

/** The plain text format of a text-layer page: the reader's own colours, family, size and spacing, and every word
 * still where it stands relative to its block. Each source row is a row of the page; in it each word starts at its
 * source position across its layout block (a table's columns, a listing's indentation, a centred title), pushed past
 * the word before it, and onto a new line, when the reader's text is larger than the source's. A paragraph gap opens
 * between blocks. Pictures (a chart, a diagram) show as windows on the source backdrop with their labels over them;
 * a vertical column stands as in the source; a display formula takes its place among the rows. */
/** A word under its reading(s) as ruby: its reading at the size measured in the source, beside the word's (the
 * browser's half em made every romaji tiny), over or under it; the other side's readings within it (furigana over
 * メアリー whose romaji is under it) ruby of their own inside its base. Readings are out of speech and copy. */
function rubyOf(word, targetDocument) {
    const annotate = (base, reading) => {
        const ruby = targetDocument.createElement('ruby');
        ruby.append(...base);
        const rt = targetDocument.createElement('rt');
        rt.textContent = reading.text;
        if (reading.size > 0 && word.size > 0) rt.style.fontSize = `${(reading.size / word.size).toFixed(3)}em`;
        rt.setAttribute('aria-hidden', 'true');
        ruby.append(rt);
        // (Stated on each: ruby-position is inherited, a reading over a letter of a word whose romaji is under it went under.)
        ruby.style.rubyPosition = reading.under ? 'under' : 'over';
        // (Romaji is set from its word's start, as the source sets it: centred, a base narrower than its romaji had
        // its letters spread apart, アメリカじんです 。.)
        if (!JP_SCRIPT.test(reading.text)) ruby.style.rubyAlign = 'start';
        return ruby;
    };
    const base = word.inner ? word.inner.map(part => part.reading ? annotate([part.text], part.reading) : part.text) : [word.text];
    return annotate(base, word.reading);
}

/** Filter out words matched by `shouldDrop`, forwarding any dropped row start (`before === '\n'`) to the next kept word. */
function stripWordsPreservingBreaks(words, shouldDrop) {
    const kept = [];
    let lineBreak = false;
    for (const word of words) {
        if (shouldDrop(word)) { lineBreak ||= word.before === '\n'; continue; }
        kept.push(lineBreak && word.before !== '\n' ? { ...word, before: '\n' } : word);
        lineBreak = false;
    }
    return kept;
}

function mad(values) {
    if (values.length < 2) return 0;
    const s = [...values].sort((a, b) => a - b);
    const mid = s.length >> 1, m = s[mid];
    let l = mid - 1, r = mid + 1, ans = 0;
    for (let k = 0; k < mid; k++) {
        const dl = l >= 0 ? m - s[l] : Infinity;
        const dr = r < s.length ? s[r] - m : Infinity;
        if (dl <= dr) { ans = dl; l--; } else { ans = dr; r++; }
    }
    return ans || 0;
}

function isFlushLeft(lines, strict = false) {
    const x0Mad = mad(lines.map(l => l.x0));
    const midMad = mad(lines.map(l => (l.x0 + l.x1) / 2));
    return strict ? x0Mad < midMad : x0Mad <= midMad;
}

function groupReadingsByRow(blockWords, words) {
    const rowOfWord = new Map();
    words.reduce((row, word, k) => {
        const at = !k || word.before === '\n' ? row + 1 : row;
        rowOfWord.set(word, at);
        return at;
    }, -1);
    const readingsOf = new Map(), loose = [];
    // A reading is what the text layer marks Ruby (/Ruby/Under|Over), whatever the recognizer read in it.
    for (const reading of blockWords.filter(word => word.furniture && (word.ruby === 'under' || word.ruby === 'over'))) {
        const r = reading.bbox, height = word => word.bbox.y1 - word.bbox.y0;
        const gap = word => Math.max(word.bbox.y0 - r.y1, r.y0 - word.bbox.y1);
        const under = reading.ruby === 'under';
        const rMidY = bboxCentre(r).y;
        const near = words.filter(word => gap(word) <= 0.8 * height(word) &&
            (under ? bboxCentre(word.bbox).y < rMidY : bboxCentre(word.bbox).y > rMidY) &&
            Math.min(word.bbox.x1, r.x1) - Math.max(word.bbox.x0, r.x0) > 0.3 * Math.min(word.bbox.x1 - word.bbox.x0, r.x1 - r.x0));
        const nearest = near.filter(word => RUBY_BASE.test(word.text)).sort((a, b) => gap(a) - gap(b))[0];
        if (!nearest) { loose.push([reading]); continue; }
        const row = rowOfWord.get(nearest);
        if (!readingsOf.has(row)) readingsOf.set(row, []);
        readingsOf.get(row).push({ reading, under });
    }
    return { rowOfWord, readingsOf, loose };
}

// A text layer that marks its readings gives each its place: a reading goes over the characters whose middles stand
// within its span in the source (the one nearest it when none does), each character to the reading nearest it. No
// order or text is guessed: furigana, its romaji, a misread い stand where they stood.
function placeMarkedReadings(units, chars, letters, under) {
    const marks = new Map();
    const owner = new Map();
    for (const [j, unit] of units.entries()) {
        const within = letters.filter(k => { const mid = (chars[k].x0 + chars[k].x1) / 2; return mid >= unit.x0 && mid <= unit.x1; });
        const own = within.length ? within : [letters.reduce((best, k) => Math.abs((chars[k].x0 + chars[k].x1) / 2 - unit.middle) < Math.abs((chars[best].x0 + chars[best].x1) / 2 - unit.middle) ? k : best, letters[0])];
        for (const k of own) {
            const mid = (chars[k].x0 + chars[k].x1) / 2, held = owner.get(k);
            if (held === undefined || Math.abs(mid - unit.middle) < Math.abs(mid - units[held].middle)) owner.set(k, j);
        }
    }
    // A reading in Latin letters (romaji) gives a written word whole, not its characters one by one: it holds the word's
    // letters on from those it stands under, up to a space or another reading's (ichinensee, set narrower than いちねんせい,
    // stood under いちねん alone and parted it from せい).
    for (const [j, unit] of units.entries()) {
        if (JP_CHAR.test(unit.text)) continue;
        const own = letters.filter(k => owner.get(k) === j);
        if (!own.length) continue;
        const at = letters.indexOf(own.at(-1)), from = letters.indexOf(own[0]);
        const joined = (a, b) => !chars.slice(Math.min(a, b), Math.max(a, b) + 1).some(c => c.ch === ' ');
        for (let i = at + 1; i < letters.length && !owner.has(letters[i]) && joined(letters[at], letters[i]); i++) owner.set(letters[i], j);
        for (let i = from - 1; i >= 0 && !owner.has(letters[i]) && joined(letters[i], letters[from]); i--) owner.set(letters[i], j);
    }
    let placed = 0;
    for (const [j, unit] of units.entries()) {
        const run = letters.filter(k => owner.get(k) === j);
        if (!run.length) continue;
        placed++;
        const kana = Array.from(unit.text);
        if (kana.length > 1 && kana.length === run.length && run.every(k => KANA_ONLY.test(chars[k].ch))) {
            run.forEach((k, i) => marks.set(k, { end: k, text: kana[i], under, size: unit.size }));
        } else {
            // (Romaji gives its word's closing mark too, desu. for です。: the mark set against it is its.)
            let end = run.at(-1);
            if (!JP_CHAR.test(unit.text)) while (end + 1 < chars.length && chars[end + 1].ch !== ' ' && !rubyLetter(chars[end + 1].ch) && !owner.has(end + 1)) end++;
            marks.set(run[0], { end, text: unit.text, under, size: unit.size });
        }
    }
    // (A reading that kept no character, its neighbour nearer each, goes with its side to a row of its own.)
    if (placed < units.length) marks.clear();
    return marks;
}

function rebuildRowWithRubies(group, chars, rubies) {
    const startsHere = k => rubies.over.has(k) || rubies.under.has(k);
    const readingOf = at => ({ text: at.text, under: at.under, size: at.size });
    const rebuilt = [];
    let k = 0, spaced = false;
    const emit = (from, to, extra) => {
        const list = chars.slice(from, to + 1);
        const source = group[list[0].word], own = [...new Set(list.map(c => group[c.word]))];
        rebuilt.push({ ...source, text: list.map(c => c.ch).join(''), bbox: { ...wordsBox(own), x0: list[0].x0, x1: list.at(-1).x1 },
            before: rebuilt.length ? (spaced ? ' ' : '') : group[0].before, ...extra });
        spaced = false;
    };
    while (k < chars.length) {
        if (chars[k].ch === ' ') { spaced = true; k++; continue; }
        // The longer reading starting here holds its characters; the other side's readings within it are its base's.
        const at = [rubies.over.get(k), rubies.under.get(k)].filter(Boolean).sort((a, b) => b.end - a.end)[0];
        if (at) {
            const others = rubies[at.under ? 'over' : 'under'], inner = [];
            for (let j = k; j <= at.end;) {
                const own = others.get(j);
                if (own && own !== at) { inner.push({ text: chars.slice(j, own.end + 1).map(c => c.ch).join(''), reading: readingOf(own) }); j = own.end + 1; continue; }
                let e = j;
                while (e + 1 <= at.end && !others.has(e + 1)) e++;
                inner.push({ text: chars.slice(j, e + 1).map(c => c.ch).join('') });
                j = e + 1;
            }
            emit(k, at.end, { reading: readingOf(at), ...(inner.some(part => part.reading) ? { inner } : {}) });
            k = at.end + 1;
            continue;
        }
        // Plain characters up to the next space, ruby or word's end.
        let end = k;
        while (end + 1 < chars.length && chars[end + 1].ch !== ' ' && !startsHere(end + 1) && chars[end + 1].word === chars[k].word) end++;
        emit(k, end, {});
        k = end + 1;
    }
    return rebuilt;
}

function attachRubyReadings(blockWords, words) {
    const { rowOfWord, readingsOf, loose } = groupReadingsByRow(blockWords, words);
    // (Words keep the spaces between them: romaji is words, a kana reading runs together.)
    const tidy = text => text.trim().replace(JP_CHAR_GAP, '').replace(/\s+/gu, ' ');
    // Rows from the last, so the earlier rows' places in `words` stay.
    for (const row of [...readingsOf.keys()].sort((a, b) => b - a)) {
        const first = words.findIndex(word => rowOfWord.get(word) === row);
        let last = first;
        while (last + 1 < words.length && rowOfWord.get(words[last + 1]) === row) last++;
        const group = words.slice(first, last + 1);
        const chars = group.flatMap((word, k) => {
            const list = Array.from(word.text), step = (word.bbox.x1 - word.bbox.x0) / Math.max(1, list.length);
            const space = k && word.before === ' ' ? [{ ch: ' ', x0: group[k - 1].bbox.x1, x1: word.bbox.x0, word: k }] : [];
            return [...space, ...list.map((ch, i) => ({ ch, x0: word.bbox.x0 + i * step, x1: word.bbox.x0 + (i + 1) * step, word: k }))];
        });
        const letters = chars.map((c, k) => rubyLetter(c.ch) ? k : -1).filter(k => k >= 0);
        const rubies = { over: new Map(), under: new Map() };
        for (const under of [false, true]) {
            const side = readingsOf.get(row).filter(entry => entry.under === under).map(entry => entry.reading).sort((a, b) => a.bbox.x0 - b.bbox.x0);
            if (!side.length) continue;
            const units = [];
            for (const reading of side) {
                const { x0, x1, y0, y1 } = reading.bbox, prev = units.at(-1), text = tidy(reading.text);
                const spacedWords = prev && reading.before === ' ' && !JP_CHAR.test(prev.text.slice(-1)) && !JP_CHAR.test(text[0]);
                if (prev && x0 - prev.x1 < (spacedWords ? 1 : 0.3) * Math.min(y1 - y0, prev.height)) {
                    prev.text += (spacedWords ? ' ' : '') + text;
                    prev.x1 = Math.max(prev.x1, x1);
                } else units.push({ text, x0, x1, height: y1 - y0, size: reading.size });
            }
            for (const unit of units) Object.assign(unit, { middle: (unit.x0 + unit.x1) / 2, width: unit.x1 - unit.x0 });
            const marks = placeMarkedReadings(units, chars, letters, under);
            const other = [...rubies[under ? 'over' : 'under']];
            const crosses = ([a, { end: b }]) => other.some(([c, { end: d }]) => a <= d && c <= b && !(a <= c && d <= b) && !(c <= a && b <= d));
            if (!marks.size || [...marks].some(crosses)) { loose.push(side); continue; }
            for (const [k, at] of marks) rubies[under ? 'under' : 'over'].set(k, at);
        }
        if (rubies.over.size || rubies.under.size) {
            words = [...words.slice(0, first), ...rebuildRowWithRubies(group, chars, rubies), ...words.slice(last + 1)];
        }
    }
    for (const group of loose) {
        const r = wordsBox(group);
        const at = words.findIndex((word, k) => (!k || word.before === '\n') && word.bbox.y0 > r.y0);
        const row = group.map((reading, k) => ({ ...reading, furniture: undefined, art: undefined, ruby: undefined,
            before: k ? (reading.before === ' ' ? ' ' : '') : at === 0 ? undefined : '\n' }));
        if (at < 0) words = [...words, ...row];
        else words = [...words.slice(0, at), ...row, { ...words[at], before: '\n' }, ...words.slice(at + 1)];
    }
    return words;
}

// Split a vector PDF's multi-word item into space-separated words so an enlarged font size can wrap cleanly.
function splitPlainWords(list) {
    return list.flatMap(word => {
        // (A word under a reading stays whole: the reading spans it.)
        if (word.vertical || word.reading || !/\s+\S/u.test(word.text)) return [word];
        const parts = word.text.trim().split(/\s+/u), total = parts.reduce((s, p) => s + p.length, 0) + parts.length - 1;
        let cursor = 0;
        return parts.map((part, k) => {
            const x0 = word.bbox.x0 + (cursor / total) * (word.bbox.x1 - word.bbox.x0);
            cursor += part.length + 1;
            const x1 = word.bbox.x0 + (Math.min(total, cursor - 1) / total) * (word.bbox.x1 - word.bbox.x0);
            return { ...word, text: part, before: k ? ' ' : word.before, bbox: { ...word.bbox, x0, x1 } };
        });
    });
}

function absorbPictureLabels(pictures, lineMeta) {
    // A "picture" the page's paragraphs run through is its decoration (a bar beside the text joined to a rule over
    // it), not a picture: no window.
    const crossed = pic => lineMeta.some(m => m.prose && Math.min(m.lb.x1, pic.bbox.x1) - Math.max(m.lb.x0, pic.bbox.x0) > m.lb.y1 - m.lb.y0 &&
        Math.min(m.lb.y1, pic.bbox.y1) - Math.max(m.lb.y0, pic.bbox.y0) > 0.5 * (m.lb.y1 - m.lb.y0));
    pictures.splice(0, pictures.length, ...pictures.filter(pic => !crossed(pic)));
    // A row continuing the row above it (at the row spacing, under it) is that text's, a label only with it.
    lineMeta.forEach((m, k) => {
        const above = lineMeta[k - 1], height = m.lb.y1 - m.lb.y0;
        if (above && m.lb.y0 - above.lb.y1 < 0.8 * height && m.lb.y0 > above.lb.y0 &&
            Math.min(m.lb.x1, above.lb.x1) - Math.max(m.lb.x0, above.lb.x0) > 0) m.after = above;
    });
    // The layout model's picture has the bounds it gave: its own labels in it, none taken from around it.
    // (Of a row only partly in it, the words in it: a badge's letter read as the first word of its
    // heading, Ⅴ Other GENKI Resources, takes the badge's letter, not the heading.)
    for (const pic of pictures) {
        for (const m of lineMeta) {
            if (m.taken || m.caption || m.prose || m.after && !m.after.taken) continue;
            const own = m.line.filter(w => pointInBbox(bboxCentre(w.bbox), pic.bbox));
            if (!own.length) continue;
            pic.words.push(...own);
            if (own.length === m.line.length) { m.taken = true; continue; }
            m.line = m.line.filter(w => !own.includes(w));
            m.lb = wordsBox(m.line);
            m.text = m.line.map(w => w.text).join(' ').trim();
        }
    }
}

function attachPictureFurniture(pictures, blockWords, typical, minBodyY, maxBodyY) {
    const attached = new Set();
    const nearPicture = (box, pic) => box.x1 >= pic.x0 - 3.5 * typical && box.x0 <= pic.x1 + 1.5 * typical &&
        box.y1 >= pic.y0 - 1.2 * typical && box.y0 <= pic.y1 + 2.5 * typical;
    for (const word of blockWords.filter(w => w.furniture && !w.ruby)) {
        const midPage = word.bbox.y0 > minBodyY + 0.5 * typical && word.bbox.y1 < maxBodyY - 0.5 * typical;
        const picture = pictures.find(item => pointInBbox(bboxCentre(word.bbox), item.bbox) ||
            (midPage && /^[-+0-9.,%]+$/u.test(word.text) && nearPicture(word.bbox, item.bbox)));
        if (picture) { picture.words.push(word); attached.add(word); }
    }
    return attached;
}

function mergeSideBySideRows(items, typical, W) {
    const lineOf = new Map(items.flatMap((item, k) => item.kind === 'row' ? item.words.map(word => [word, k]) : []));
    const rowItems = items.filter(item => item.kind === 'row');
    // (Short: each stretch of it, words no more than two type sizes apart, under 0.4 of the page; as read, before joining.
    // Two table cells the text layer read as one line are two short stretches: 1 いちねんせい 3 さんねんせい, whose
    // 5 ごねんせい stood a row below.)
    for (const item of rowItems) {
        const words = [...item.words].sort((a, b) => a.bbox.x0 - b.bbox.x0);
        let start = words[0].bbox.x0, end = words[0].bbox.x1, widest = 0;
        for (const word of words.slice(1)) {
            if (word.bbox.x0 - end > 2 * typical) { widest = Math.max(widest, end - start); start = word.bbox.x0; }
            end = Math.max(end, word.bbox.x1);
        }
        item.short = Math.max(widest, end - start) < 0.4 * W;
    }
    for (let i = 0; i < rowItems.length; i++) {
        const a = rowItems[i];
        if (a.merged) continue;
        for (const b of rowItems.slice(i + 1)) {
            if (b.merged) continue;
            // (Boxes a little over each other are still apart: a logo's bracket in both, "初級日本語 [げんき]".)
            const slop = 0.5 * Math.min(a.bottom - a.top, b.bottom - b.top);
            const apart = a.words.every(w => b.words.every(v => w.bbox.x1 <= v.bbox.x0 + slop || v.bbox.x1 <= w.bbox.x0 + slop));
            if (yOverlapShare({ y0: a.top, y1: a.bottom }, { y0: b.top, y1: b.bottom }) < 0.5 || !apart ||
                ((!a.region || b.region !== a.region) && !(a.short && b.short))) continue;
            a.words = [...a.words, ...b.words].sort((p, q) => p.bbox.x0 - q.bbox.x0)
                .map((word, k, list) => !k ? { ...word, before: '\n' } : lineOf.get(list[k - 1]) === lineOf.get(word) ? word : { ...word, before: ' ' });
            for (const word of a.words) lineOf.set(word, lineOf.get(word) ?? i);
            a.top = Math.min(a.top, b.top);
            a.bottom = Math.max(a.bottom, b.bottom);
            b.merged = true;
        }
    }
    for (let k = items.length - 1; k >= 0; k--) if (items[k].merged) items.splice(k, 1);
}

function attachInlinePictures(items, pictures, typical) {
    // A picture no taller than a couple of rows set in a row's band (a badge, an icon beside its words: げんき Ⅰ) stands in
    // that row at its place among the words, not as a window of its own between the rows.
    for (const pic of [...pictures]) {
        const h = pic.bbox.y1 - pic.bbox.y0, middle = bboxCentre(pic.bbox).y;
        const row = items.find(item => item.kind === 'row' && item.top <= middle && item.bottom >= middle);
        if (!row || h > 2.5 * (row.bottom - row.top)) continue;
        const at = row.words.findIndex(word => word.bbox.x0 > pic.bbox.x0);
        const inline = { text: '', picture: true, bbox: pic.bbox, size: typical, before: ' ' };
        row.words = at < 0 ? [...row.words, inline] : at === 0 ? [{ ...inline, before: row.words[0].before }, { ...row.words[0], before: ' ' }, ...row.words.slice(1)]
            : [...row.words.slice(0, at), inline, ...row.words.slice(at)];
        pictures.splice(pictures.indexOf(pic), 1);
    }
}

function findBesideColumns(items, pageX1, pageX0, typical) {
    const besideOf = new Map(), sideRows = new Set();
    for (const pic of items.filter(item => item.kind === 'picture')) {
        const within = item => item.kind === 'row' && !item.furniture && !sideRows.has(item) && item.top >= pic.bbox.y0 - 0.5 * typical && item.bottom <= pic.bbox.y1 + 0.5 * typical;
        const sides = [['left', box => box.x1 <= pic.bbox.x0], ['right', box => box.x0 >= pic.bbox.x1]]
            .map(([side, clear]) => ({ side, clear, rows: items.filter(item => within(item) && clear(wordsBox(item.words))) })).filter(entry => entry.rows.length);
        if (sides.length !== 1) continue;
        const { side, clear, rows } = sides[0];
        const span = wordsBox(rows.flatMap(item => item.words));
        // (Two columns have text of their own over or under the picture, in its column; text set beside a picture
        // that runs on under it across the page has none: GENKI-Online's lines beside its QR code.)
        const others = items.filter(item => item.kind === 'row' && !within(item)).map(item => wordsBox(item.words));
        const columnOn = others.some(box => clear(box) && box.x0 < span.x1 && box.x1 > span.x0);
        const pictureColumn = others.some(box => !(box.x0 < span.x1 && box.x1 > span.x0) && box.x0 < pic.bbox.x1 && box.x1 > pic.bbox.x0);
        if (columnOn && pictureColumn) continue;
        besideOf.set(pic, { side, rows, frame: side === 'right' ? { x0: pic.bbox.x1, w: Math.max(1, pageX1 - pic.bbox.x1) } : { x0: pageX0, w: Math.max(1, pic.bbox.x0 - pageX0) } });
        for (const item of rows) sideRows.add(item);
    }
    return { besideOf, sideRows };
}

function buildPlainLayout(block, maths, words) {
    const W = block.bbox.x1, H = block.bbox.y1;
    const typical = median(words.filter(word => !word.art).flatMap(word => Array(Math.min(40, word.text.length)).fill(word.size))) || 12;
    const minBodyY = words.length ? Math.min(...words.map(w => w.bbox.y0)) : 0;
    const maxBodyY = words.length ? Math.max(...words.map(w => w.bbox.y1)) : H;
    // A word of a layout block belongs to its region (the text layer says which); one in none by where it stands.
    const regionOf = word => word.region !== undefined ? block.regions[word.region]
        : block.regions.filter(region => pointInBbox(bboxCentre(word.bbox), region.bbox)).sort((a, b) => bboxArea(a.bbox) - bboxArea(b.bbox))[0] || null;
    const pictures = (block.pictures || []).map(bbox => ({ kind: 'picture', bbox: { ...bbox }, words: [] }));
    const tables = (block.tables || []).map(table => ({ kind: 'table', table, words: [],
        bbox: { x0: table.xs[0], y0: table.ys[0], x1: table.xs.at(-1), y1: table.ys.at(-1) } }));
    const tableOf = word => tables.find(item => word.region !== undefined ? word.region === item.table.region : pointInBbox(bboxCentre(word.bbox), item.bbox));
    words = stripWordsPreservingBreaks(words, word => {
        const item = tableOf(word);
        if (!item) return false;
        item.words.push(word);
        return true;
    });
    const lines = [];
    for (const word of words) {
        if (!lines.length || word.before === '\n') lines.push([]);
        lines[lines.length - 1].push(word);
    }
    const regionLines = new Map();
    for (const line of lines) { const r = regionOf(line[0]); if (r) regionLines.set(r, (regionLines.get(r) || 0) + 1); }
    const lineMeta = lines.map(line => {
        const text = line.map(w => w.text).join(' ').trim();
        const lb = wordsBox(line), r = regionOf(line[0]);
        const caption = CAPTION_LINE.test(text);
        const prose = !caption && !line.every(word => word.art) && ((regionLines.get(r) || 0) >= 3 || lb.x1 - lb.x0 > 0.62 * W);
        return { line, text, lb, r, caption, prose, taken: false };
    });
    absorbPictureLabels(pictures, lineMeta);
    const pageAngle = median(words.map(word => word.angle || 0)) || 0;
    const turned = new Set(lineMeta.filter(m => !m.taken && m.line.some(word => word.angle !== undefined && Math.abs(word.angle - pageAngle) > 10)).map(m => m.r || m));
    const items = [], columns = new Map();
    for (const m of lineMeta) {
        if (m.taken) continue;
        const { line, lb, r } = m;
        if (turned.has(r || m)) {
            const key = r || m;
            if (!columns.has(key)) { columns.set(key, { kind: 'box', bbox: r?.bbox, words: [] }); items.push(columns.get(key)); }
            columns.get(key).words.push(...line);
            continue;
        }
        if (line.every(word => word.vertical)) {
            if (!columns.has(r)) { columns.set(r, { kind: 'box', bbox: r?.bbox, words: [] }); items.push(columns.get(r)); }
            columns.get(r).words.push(...line);
            continue;
        }
        items.push({ kind: 'row', words: line, region: r, top: lb.y0, bottom: lb.y1 });
    }
    const pictureAttached = attachPictureFurniture(pictures, block.words, typical, minBodyY, maxBodyY);
    for (const [key, item] of columns) item.bbox = key?.bbox && key.role ? bboxUnion(key.bbox, wordsBox(item.words)) : wordsBox(item.words);
    mergeSideBySideRows(items, typical, W);
    const plainMaths = maths.map(m => ({ kind: 'math', bbox: m.bbox, latex: m.latex, label: m.label }));
    for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (item.kind !== 'row') continue;
        const text = item.words.map(w => w.text).join('').trim();
        if (!/^\([\dA-Za-z.]+\)$/u.test(text)) continue;
        const host = plainMaths.find(m => !m.label && item.bottom >= m.bbox.y0 - typical && item.top <= m.bbox.y1 + typical);
        if (host) { host.label = text; items.splice(i, 1); }
    }
    attachInlinePictures(items, pictures, typical);
    // Running heads, page numbers and footers (non-ruby, non-picture furniture) render visibly at their source rows
    // while staying aria-hidden / overflow-guarded so TTS and Edge Read Aloud skip them.
    const pageFurniture = block.words.filter(word => word.furniture && !word.ruby && !pictureAttached.has(word));
    const furnitureRows = groupVisualRows(pageFurniture, {
        sortBy: (a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0,
        match: (row, word) => yOverlapShare(row, word.bbox) >= 0.5
    }).map(row => ({
        kind: 'row', furniture: true, region: null, top: row.y0, bottom: row.y1,
        words: row.items.map((word, k) => ({ ...word, before: k ? (word.before === '\n' || !word.before ? ' ' : word.before) : undefined }))
    }));
    for (const fRow of furnitureRows) {
        const at = items.findIndex(item => (item.kind === 'row' ? item.top : item.bbox?.y0 ?? Infinity) > fRow.top);
        items.splice(at < 0 ? items.length : at, 0, fRow);
    }
    const allBoxes = [...items.flatMap(i => i.kind === 'row' ? i.words.map(w => w.bbox) : i.bbox ? [i.bbox] : []), ...pictures.map(p => p.bbox), ...plainMaths.map(m => m.bbox),
        ...tables.map(t => t.bbox)];
    const pageX0 = allBoxes.length ? Math.max(0, Math.min(...allBoxes.map(b => b.x0))) : 0;
    const pageX1 = allBoxes.length ? Math.min(W, Math.max(...allBoxes.map(b => b.x1))) : W;
    const spanW = Math.max(0.5 * W, pageX1 - pageX0);
    const windows = items.filter(item => item.kind === 'box');
    items.splice(0, items.length, ...items.filter(item => item.kind !== 'box'));
    const others = box => [...items.flatMap(item => item.kind === 'row' ? item.words.map(word => word.bbox) : item.bbox ? [item.bbox] : []),
        ...pictures.map(p => p.bbox), ...plainMaths.map(m => m.bbox), ...tables.map(t => t.bbox), ...windows.map(w => w.bbox)].filter(other => other !== box);
    for (const window of windows) window.aside = !others(window.bbox).some(other => bboxOverlaps(other, window.bbox)) &&
        items.some(item => item.kind === 'row' && item.bottom > window.bbox.y0 && item.top < window.bbox.y1);
    for (const extra of [...pictures, ...plainMaths, ...tables.filter(t => t.words.length), ...windows].sort((a, b) => a.bbox.y0 - b.bbox.y0)) {
        const at = items.findIndex(item => item.kind === 'row' && (extra.aside ? item.bottom > extra.bbox.y0 : item.top >= extra.bbox.y0));
        items.splice(at < 0 ? items.length : at, 0, extra);
    }
    const { besideOf, sideRows } = findBesideColumns(items, pageX1, pageX0, typical);
    const pitches = [];
    items.forEach((item, k) => {
        const above = items[k - 1];
        if (item.kind !== 'row' || above?.kind !== 'row' || sideRows.has(item) || sideRows.has(above)) return;
        const step = (item.top - above.top) / typical;
        if (step > 1 && step < 3 && Math.abs(wordsBox(item.words).x0 - wordsBox(above.words).x0) < 3 * typical) pitches.push(step);
    });
    const leading = Math.min(2, median(pitches) ?? 1.6);
    const shown = items.map(item => item.kind === 'row' ? wordsBox(item.words) : !item.aside && item.bbox || null);
    const blanks = blankRows(shown, k => items[k].kind === 'row', () => -1, leading * typical, typical);
    for (const [pic, { rows }] of besideOf) {
        const top = [pic, ...rows].map(item => items.indexOf(item)).reduce((best, k) => shown[k].y0 < shown[best].y0 ? k : best);
        blanks[items.indexOf(pic)] = blanks[top];
    }
    return { items, besideOf, sideRows, blanks, pageX0, spanW, typical };
}

function renderPlainWordSpan(word, k, list, frame, { spanW, W, H, backdrop, targetDocument, assetUrl }) {
    const span = targetDocument.createElement('span');
    span.className = 'pdf-plain-word';
    span.dataset.x0 = word.bbox.x0.toFixed(1);
    span.dataset.size = word.size;
    span.dataset.at = Math.min(0.98, Math.max(0, (word.bbox.x0 - frame.x0) / frame.w)).toFixed(4);
    if (k && word.before === ' ') span.dataset.spaced = 'true';
    if (k && word.bbox.x0 - list[k - 1].bbox.x1 > Math.min(word.size, list[k - 1].size)) span.dataset.apart = 'true';
    const next = list[k + 1];
    const w = shrunkWordWidth(word, next, false);
    span.dataset.share = Math.max(0.002, w / frame.w).toFixed(4);
    span.dataset.chars = String(Array.from(word.text).length);
    span.style.fontSize = `calc(${(word.size / spanW * 100).toFixed(3)}cqw * var(--plain-scale, 1) * var(--plain-fit, 1))`;
    if (word.fontStyle) span.style.fontStyle = word.fontStyle;
    if (word.fontWeight) span.style.fontWeight = String(word.fontWeight);
    if (word.picture) {
        const { x0, y0, x1, y1 } = word.bbox, pw = x1 - x0, ph = y1 - y0;
        span.classList.add('pdf-plain-inline-picture');
        span.style.width = (pw / word.size).toFixed(3) + 'em';
        span.style.height = (ph / word.size).toFixed(3) + 'em';
        if (backdrop) {
            span.style.backgroundImage = `url("${assetUrl(backdrop.imageUrl)}")`;
            span.style.backgroundSize = `${(W / pw * 100).toFixed(3)}% ${(H / ph * 100).toFixed(3)}%`;
            span.style.backgroundPosition = `${W > pw ? (x0 / (W - pw) * 100).toFixed(3) : 0}% ${H > ph ? (y0 / (H - ph) * 100).toFixed(3) : 0}%`;
        }
    } else if (word.reading) span.append(rubyOf(word, targetDocument));
    else span.textContent = word.text;
    addSeparator(span, next ? next.before || '' : '\n', targetDocument);
    return span;
}

function renderPlainRow(item, previous, frame, context) {
    const row = context.targetDocument.createElement('div');
    row.className = 'pdf-plain-row';
    if (item.furniture) {
        row.classList.add('pdf-plain-furniture');
        row.setAttribute('aria-hidden', 'true');
        const overflow = context.targetDocument.createElement('span');
        overflow.className = 'pdf-placed-overflow';
        row.append(overflow);
    }
    if (!previous || previous.region !== item.region || Boolean(previous.furniture) !== Boolean(item.furniture) || item.top - previous.bottom > 0.7 * context.typical) row.classList.add('pdf-plain-break');
    splitPlainWords(item.words).forEach((word, k, list) => row.append(renderPlainWordSpan(word, k, list, frame, context)));
    if (!item.furniture && item.words.length <= 4 && item.words.some(word => word.size > 1.25 * context.typical)) row.dataset.display = 'true';
    return row;
}

function renderPlainTable(item, { spanW, pageX0, targetDocument }) {
    const { table } = item, xs = table.xs, ys = table.ys, w = xs.at(-1) - xs[0];
    const unruledTable = !table.cells.some(cell => cell.ruled);
    const wrap = targetDocument.createElement('div');
    wrap.className = 'pdf-plain-table-wrap';
    wrap.style.width = Math.min(100, w / spanW * 100).toFixed(3) + '%';
    wrap.style.marginLeft = Math.max(0, Math.min(100 - w / spanW * 100, (xs[0] - pageX0) / spanW * 100)).toFixed(3) + '%';
    const element = targetDocument.createElement('table');
    element.className = 'pdf-plain-table';
    const columns = targetDocument.createElement('colgroup');
    for (let c = 0; c + 1 < xs.length; c++) {
        const col = targetDocument.createElement('col');
        col.style.width = ((xs[c + 1] - xs[c]) / w * 100).toFixed(3) + '%';
        columns.append(col);
    }
    element.append(columns);
    const box = cell => ({ x0: xs[cell.c], x1: xs[cell.c + cell.cs], y0: ys[cell.r], y1: ys[cell.r + cell.rs] });
    const held = new Map(table.cells.map(cell => [cell, []]));
    for (const word of item.words) {
        const { x, y } = bboxCentre(word.bbox);
        const distance = cell => { const b = box(cell); return Math.max(0, b.x0 - x, x - b.x1) + Math.max(0, b.y0 - y, y - b.y1); };
        held.get(table.cells.reduce((best, cell) => distance(cell) < distance(best) ? cell : best))?.push(word);
    }
    const linesOfCell = list => groupVisualRows(list, {
        sortBy: (a, b) => a.bbox.x0 - b.bbox.x0 || a.bbox.y0 - b.bbox.y0,
        sortItemsByX: false,
        match: (line, word) => yOverlapShare(line, word.bbox) >= 0.5 ||
            word.bbox.x0 >= line.x1 - 0.1 * word.size && word.bbox.y0 < line.y1 - 0.2 * word.size && word.bbox.y1 > line.y0 + 0.2 * word.size
    }).map(r => ({ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, words: r.items }));
    const cellLines = new Map(table.cells.map(cell => [cell, linesOfCell(held.get(cell))]));
    const colFlushLeft = new Set();
    for (let c = 0; c + 1 < xs.length; c++) {
        const colW = xs[c + 1] - xs[c];
        const colLines = table.cells.filter(cell => cell.c === c && cell.cs === 1).flatMap(cell => cellLines.get(cell));
        if (colLines.length < 2) continue;
        const minWidth = Math.min(...colLines.map(l => l.x1 - l.x0));
        if (isFlushLeft(colLines, true) && minWidth < 0.65 * colW) colFlushLeft.add(c);
    }
    const cellWord = (word, size) => {
        const span = targetDocument.createElement('span');
        span.className = 'pdf-plain-cell-word';
        if (word.size !== size) span.style.fontSize = `${(word.size / size).toFixed(3)}em`;
        if (word.fontStyle) span.style.fontStyle = word.fontStyle;
        if (word.fontWeight) span.style.fontWeight = String(word.fontWeight);
        if (word.reading) span.append(rubyOf(word, targetDocument));
        else span.textContent = word.text;
        return span;
    };
    const body = targetDocument.createElement('tbody');
    for (let r = 0; r + 1 < ys.length; r++) {
        const tr = targetDocument.createElement('tr');
        for (const cell of table.cells.filter(cell => cell.r === r).sort((a, b) => a.c - b.c)) {
            const td = targetDocument.createElement('td');
            if (cell.cs > 1) td.colSpan = cell.cs;
            if (cell.rs > 1) td.rowSpan = cell.rs;
            if (!cell.ruled) td.className = 'pdf-plain-cell-open';
            if (unruledTable) td.style.verticalAlign = 'top';
            const list = held.get(cell), lines = cellLines.get(cell), b = box(cell);
            if (list.length) {
                const ink = wordsBox(list), off = ((ink.x0 + ink.x1) / 2 - (b.x0 + b.x1) / 2) / (b.x1 - b.x0);
                const multiFlushLeft = lines.length >= 2 && isFlushLeft(lines) &&
                    lines.some(l => l.x1 - l.x0 >= 0.55 * (b.x1 - b.x0));
                const inFlushCol = cell.cs === 1 && colFlushLeft.has(cell.c);
                if (Math.abs(off) < 0.15 && !multiFlushLeft && !inFlushCol) td.style.textAlign = 'center';
            }
            for (const line of lines) {
                const row = targetDocument.createElement('div'), size = median(line.words.map(word => word.size));
                row.className = 'pdf-plain-cell-line';
                row.style.fontSize = `calc(${(size / spanW * 100).toFixed(3)}cqw * var(--plain-scale, 1))`;
                line.words.forEach((word, k, all) => {
                    if (k && (word.before === ' ' || word.bbox.x0 - all[k - 1].bbox.x1 > 0.3 * Math.min(word.size, all[k - 1].size))) row.append(' ');
                    row.append(cellWord(word, size));
                });
                td.append(row);
            }
            tr.append(td);
        }
        body.append(tr);
    }
    element.append(body);
    wrap.append(element);
    return wrap;
}

function appendPlainWindow(page, item, items, k, besideOf, pictureRows, spaced, context) {
    const { W, H, pageX0, spanW, backdrop, targetDocument, assetUrl } = context;
    const { x0, y0, x1, y1 } = item.bbox, w = x1 - x0, h = y1 - y0;
    const box = targetDocument.createElement('div');
    box.className = item.kind === 'picture' ? 'pdf-plain-picture' : 'pdf-plain-box';
    box.style.width = Math.min(100, w / spanW * 100).toFixed(3) + '%';
    box.style.marginLeft = Math.max(0, Math.min(100 - w / spanW * 100, (x0 - pageX0) / spanW * 100)).toFixed(3) + '%';
    box.style.aspectRatio = `${w} / ${h}`;
    box.style.flex = 'none';
    if (item.kind === 'picture' && backdrop) {
        box.style.backgroundImage = `url("${assetUrl(backdrop.imageUrl)}")`;
        box.style.backgroundSize = `${(W / w * 100).toFixed(3)}% ${(H / h * 100).toFixed(3)}%`;
        box.style.backgroundPosition = `${W > w ? (x0 / (W - w) * 100).toFixed(3) : 0}% ${H > h ? (y0 / (H - h) * 100).toFixed(3) : 0}%`;
    }
    windowWords(box, item.words, item.bbox, targetDocument, word => item.kind !== 'picture' ? {} : word.art ? { art: true } : { color: word.color });
    const beside = besideOf.get(item);
    if (beside) {
        box.style.marginLeft = '';
        const band = targetDocument.createElement('div');
        band.className = `pdf-plain-band pdf-plain-text-${beside.side}`;
        const side = targetDocument.createElement('div');
        side.className = 'pdf-plain-side';
        let before = null;
        for (const row of beside.rows) { side.append(renderPlainRow(row, before, beside.frame, context)); before = row; }
        band.append(box, side);
        page.append(spaced(band, k));
        return;
    }
    if (item.aside) {
        const aside = targetDocument.createElement('div');
        aside.className = 'pdf-plain-aside';
        box.style.marginTop = (((y0 - (items[k + 1]?.top ?? y0)) / spanW) * 100).toFixed(3) + 'cqw';
        aside.append(box);
        page.append(aside);
        return;
    }
    const last = pictureRows.at(-1);
    if (last && page.lastElementChild === last.row && yOverlapShare({ y0, y1 }, last) >= 0.5) {
        last.members.push({ box, x0, x1 });
        last.members.sort((a, b) => a.x0 - b.x0);
        let end = pageX0;
        for (const member of last.members) {
            member.box.style.marginLeft = (Math.max(0, member.x0 - end) / spanW * 100).toFixed(3) + '%';
            end = Math.max(end, member.x1);
        }
        last.row.replaceChildren(...last.members.map(member => member.box));
        last.y0 = Math.min(last.y0, y0); last.y1 = Math.max(last.y1, y1);
        return;
    }
    const row = targetDocument.createElement('div');
    row.className = 'pdf-plain-pictures';
    row.style.display = 'flex';
    row.style.alignItems = 'flex-start';
    box.style.flex = 'none';
    row.append(box);
    pictureRows.push({ row, members: [{ box, x0, x1 }], y0, y1 });
    page.append(spaced(row, k));
}

function renderPlainPage(block, maths, targetDocument, assetUrl, math, equationNumber) {
    const W = block.bbox.x1, H = block.bbox.y1;
    const page = targetDocument.createElement('div');
    page.className = 'pdf-plain-page';
    const words = attachRubyReadings(block.words, stripWordsPreservingBreaks(block.words, word => word.furniture));
    const { items, besideOf, sideRows, blanks, pageX0, spanW, typical } = buildPlainLayout(block, maths, words);
    const context = { W, H, pageX0, spanW, typical, backdrop: block.backdrop, targetDocument, assetUrl };
    const spaced = (element, k) => { if (blanks[k]) element.style.marginTop = `${blanks[k]}lh`; return element; };
    let previous = null;
    const pictureRows = [];
    for (const [k, item] of items.entries()) {
        if (sideRows.has(item)) continue;
        if (item.kind === 'row') {
            page.append(spaced(renderPlainRow(item, previous, { x0: pageX0, w: spanW }, context), k));
            previous = item;
            continue;
        }
        if (!item.aside) previous = null;
        if (item.kind === 'table') {
            page.append(spaced(renderPlainTable(item, context), k));
        } else if (item.kind === 'math') {
            const equation = targetDocument.createElement('div');
            equation.className = 'pdf-equation';
            equation.append(math(item.latex, true, 1));
            if (item.label && equationNumber) equation.append(equationNumber(item.label));
            page.append(spaced(equation, k));
        } else {
            appendPlainWindow(page, item, items, k, besideOf, pictureRows, spaced, context);
        }
    }
    page.addEventListener('copy', event => copyPlaced(event, targetDocument, W));
    const probe = targetDocument.createElement('span');
    probe.className = 'pdf-plain-probe';
    probe.setAttribute('aria-hidden', 'true');
    probe.textContent = 'MMMMMMMMMM';
    page.append(probe);
    if (typeof ResizeObserver === 'function') {
        page.observer = new ResizeObserver(() => layoutPlainRows(page));
        page.observer.observe(page);
        page.observer.observe(probe);
    }
    return page;
}

/** Places a plain page's words in their rows in their natural widths (stretched to its source width word by word, a
 * row's letters looked of different sizes): a row's first word and a word set apart in the source (a table's column)
 * at its source position across the row, the others after the word before at a space; wrapping within the row only
 * when it runs past the right edge. */
function layoutPlainRows(page) {
    const pageWidth = page.clientWidth;
    if (!pageWidth) return;
    const view = page.ownerDocument.defaultView;
    const pageStyle = view.getComputedStyle(page);
    const scale = (parseFloat(pageStyle.fontSize) || 24) / 24;
    const factor = ((parseFloat(pageStyle.lineHeight) / parseFloat(pageStyle.fontSize)) || 2.0) / 1.5;
    page.style.setProperty('--plain-scale', scale.toFixed(3));
    // (Rows of a column beside a picture are placed across that column.)
    const ROWS = ':scope > .pdf-plain-row, :scope > .pdf-plain-band > .pdf-plain-side > .pdf-plain-row';
    for (const s of page.querySelectorAll(':scope > .pdf-plain-row > .pdf-plain-word, :scope > .pdf-plain-band > .pdf-plain-side > .pdf-plain-row > .pdf-plain-word')) {
        if (s.style.letterSpacing) s.style.letterSpacing = '';
        // (A word folded at the last width is measured whole again.)
        if (s.style.whiteSpace) for (const key of ['width', 'whiteSpace', 'overflowWrap', 'lineHeight']) s.style[key] = '';
    }
    // A display row too long for the reader's size is set smaller to stay one row, as in the source, not wrapped.
    for (const row of page.querySelectorAll(ROWS)) {
        if (row.dataset.display !== 'true') continue;
        row.style.removeProperty('--plain-fit');
        const width = row.parentElement === page ? pageWidth : row.parentElement.clientWidth;
        const spans = [...row.querySelectorAll(':scope > .pdf-plain-word')];
        const total = spans.reduce((sum, span, k) => sum + span.offsetWidth + (k && span.dataset.spaced === 'true' ? 0.25 * span.offsetHeight : 0), 0) +
            Math.max(0, Number(spans[0]?.dataset.at || 0) * width);
        if (width && total > width) row.style.setProperty('--plain-fit', (width / total * 0.98).toFixed(3));
    }
    const rows = [...page.querySelectorAll(ROWS)].map(row => ({
        row, width: row.parentElement === page ? pageWidth : row.parentElement.clientWidth,
        spans: [...row.querySelectorAll(':scope > .pdf-plain-word')].map(span => ({
            span, w: span.offsetWidth, h: span.offsetHeight,
            at: Number(span.dataset.at), share: Number(span.dataset.share), chars: Number(span.dataset.chars),
            spaced: span.dataset.spaced === 'true', apart: span.dataset.apart === 'true'
        }))
    }));
    for (const { row, spans, width } of rows) {
        if (!spans.length || !width) continue;
        const line = Math.max(...spans.map(s => s.h)) * Math.max(1.05, factor);
        const indent = Math.min(spans[0].at * width, 0.5 * width);
        let right = 0, top = 0;
        // Each word at its source position across the row, or after the word before where the reader's wider letters
        // would run into it: at a space when the source has one (or a gap: a table's columns), touching when it has none
        // (a word's pieces). (Only words more than an em from the one before stood at their places, the rest packed
        // after it: a letter-spaced heading's P r a c t i c e read P ra c t i c e.) A row running past the edge draws
        // its words in towards it from the right (the bar's 会話·文法編 moved over for its Conversation and Grammar; a
        // cover's THIRD EDITION, alone at the right, against the edge); only a row whose words do not fit so wraps,
        // and a wrapped line's words follow one another.
        const gap = k => k && (spans[k].spaced || spans[k].apart) ? 0.25 * spans[k].h : 0;
        const lefts = [];
        spans.forEach((s, k) => lefts.push(k ? Math.max(s.at * width, lefts[k - 1] + spans[k - 1].w + gap(k)) : s.at * width));
        if (lefts.at(-1) + spans.at(-1).w > width) {
            let limit = width;
            for (let k = spans.length - 1; k >= 0; k--) {
                lefts[k] = Math.min(lefts[k], limit - spans[k].w);
                limit = lefts[k] - gap(k);
            }
        }
        const fits = lefts[0] >= 0 && lefts.at(-1) + spans.at(-1).w <= width + 0.5;
        let below = line;   // the current line's height: more where a word was folded over lines of its own
        let wrapped = false;
        spans.forEach((s, k) => {
            s.span.style.letterSpacing = '';
            s.span.style.transform = '';
            const after = k ? right + gap(k) : 0;
            let left = fits ? lefts[k] : wrapped ? after : Math.max(s.at * width, after);
            if (!fits && k && (left + s.w > width || right > width) && left > indent) { top += below; below = line; left = indent; wrapped = true; }
            // A word longer than the row itself (a Japanese line, one word for want of spaces, at a large size) folds
            // within the row's width, as text does, instead of running out past the page.
            let h = s.h;
            if (left + s.w > width + 0.5) {
                left = Math.min(left, indent);
                s.span.style.whiteSpace = 'pre-wrap';
                s.span.style.overflowWrap = 'anywhere';
                s.span.style.lineHeight = String(Math.max(1.05, factor));
                s.span.style.width = Math.max(s.h, width - left).toFixed(1) + 'px';
                h = s.span.offsetHeight;
                below = Math.max(below, h);
            }
            s.span.style.left = left.toFixed(1) + 'px';
            s.span.style.top = (top + (h > s.h ? 0 : (line - s.h) / 2)).toFixed(1) + 'px';
            right = h > s.h ? width + 1 : left + s.w;
        });
        row.style.height = (top + below).toFixed(1) + 'px';
    }
    for (const equation of page.querySelectorAll(':scope > .pdf-equation')) {
        const mathEl = equation.querySelector('.pdf-math, .pdf-math-source');
        const numEl = equation.querySelector('.pdf-equation-number');
        if (!mathEl) continue;
        mathEl.style.fontSize = '';
        const avail = Math.max(80, pageWidth - (numEl ? numEl.offsetWidth + 24 : 0));
        if (mathEl.scrollWidth > avail) mathEl.style.fontSize = Math.max(0.45, avail / mathEl.scrollWidth).toFixed(3) + 'em';
    }
}

/** A reader text-layer page as its source lays it out: the source page without its text behind, each word where it
 * stands in the source's size and ink colour (sizes in container width units, so the page scales as a whole). Once
 * laid out, each word is stretched or narrowed to its source width: the reader's font is not the source's. */
function renderPlacedPage(block, targetDocument, assetUrl) {
    const pageSize = { width: block.bbox.x1, height: block.bbox.y1 };
    const box = targetDocument.createElement('div');
    box.className = 'pdf-placed-page';
    box.pageSize = pageSize;
    box.formulas = [];   // display formulas placed in it: [element, width share, height share], fitted below
    box.style.aspectRatio = `${pageSize.width} / ${pageSize.height}`;
    box.dataset.ttsText = block.text;
    if (block.backdrop) box.style.backgroundImage = `url("${assetUrl(block.backdrop.imageUrl)}")`;
    const spans = [];
    // Group words into horizontal rows (or vertical columns) so each row owns its horizontal band on the page:
    // dragging into empty space beside a short code line stays on that line instead of jumping to the top of the page.
    const rows = [];
    for (const word of block.words) {
        const last = rows[rows.length - 1];
        if (!last || word.before === '\n' || Boolean(word.furniture) !== last.furniture || Boolean(word.vertical) !== last.vertical || word.angle !== last.angle) {
            rows.push({ furniture: Boolean(word.furniture), vertical: Boolean(word.vertical), angle: word.angle, words: [word] });
        } else {
            last.words.push(word);
        }
    }
    for (const r of rows) r.bbox = wordsBox(r.words);
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        // (A row at an angle, as a column, keeps to its own box.)
        const own = r.vertical || r.angle !== undefined;
        const sharedY = rows.some((o, j) => j !== i && yOverlapShare(r.bbox, o.bbox) > 0.15);
        const next = rows[i + 1];
        const y0 = own || sharedY ? r.bbox.y0 : i === 0 ? 0 : r.bbox.y0;
        const y1 = own || sharedY ? r.bbox.y1 : i === rows.length - 1 ? pageSize.height : next && !next.vertical && next.bbox.y0 > r.bbox.y0 ? Math.max(r.bbox.y1, next.bbox.y0) : r.bbox.y1;
        const band = {
            x0: own || sharedY ? r.bbox.x0 : 0,
            y0,
            x1: own || sharedY ? r.bbox.x1 : pageSize.width,
            y1: Math.max(y0 + 1, y1)
        };
        const rowDiv = targetDocument.createElement('div');
        if (r.furniture) {
            rowDiv.className = 'pdf-placed-furniture';
            rowDiv.setAttribute('aria-hidden', 'true');
            const overflow = targetDocument.createElement('span');
            overflow.className = 'pdf-placed-overflow';
            rowDiv.appendChild(overflow);
        } else {
            rowDiv.className = 'pdf-placed-row';
        }
        place(rowDiv, band, pageSize, true);
        const bandSize = { width: band.x1 - band.x0, height: band.y1 - band.y0 };
        r.words.forEach((word, j) => {
            const nextWord = r.words[j + 1];
            spans.push(appendPlacedWord(rowDiv, word, nextWord, {
                origin: band, frameSize: bandSize, containerWidth: pageSize.width,
                separator: nextWord ? nextWord.before || '' : i + 1 < rows.length ? '\n' : '',
                look: { art: word.art, color: word.color }, targetDocument
            }));
        });
        box.appendChild(rowDiv);
    }
    // Where the words and pictures lie across the page: the white margins outside may be cropped (pdf-layout-view.js).
    const inked = [...block.words.map(word => word.bbox), ...(block.pictures || [])];
    if (inked.length) box.textSpan = { left: Math.min(...inked.map(b => b.x0)) / pageSize.width, right: Math.max(...inked.map(b => b.x1)) / pageSize.width };
    box.addEventListener('copy', event => copyPlaced(event, targetDocument, pageSize.width));
    if (typeof ResizeObserver === 'function') {
        // The page and each formula (KaTeX may draw it later) are observed; a transform changes no observed size.
        box.observer = new ResizeObserver(() => {
            const width = box.clientWidth;
            if (!width) return;
            // All widths read before any is written: one layout pass.
            // A vertical word's length is its height (sizes are in container widths both ways).
            const natural = naturalWidths(spans, width);
            const formulas = box.formulas.map(([element]) => [element.scrollWidth, element.scrollHeight]);
            // KaTeX's boxes stand taller than the source's ink (struts, limits): a formula takes its source's width,
            // its height only caps it (at 1.3 times the box), and it is centred on its box.
            box.formulas.forEach(([element, shareX, shareY], k) => {
                const [w, h] = formulas[k];
                if (!w || !h) return;
                const scale = Math.min(1.5, shareX * width / w, 1.3 * shareY * width / h);
                element.style.transform = `translateY(${((shareY * width - scale * h) / 2).toFixed(1)}px) scale(${scale.toFixed(3)})`;
            });
            fitWords(spans, natural, width);
        });
        box.observer.observe(box);
    }
    return box;
}

// Native single-column pages keep their source whitespace, including the space before the first and after
// the last block. Flexible gaps absorb changes of font and window size. Text always gets its full natural
// height, so enlarged paragraphs can wrap and push following blocks down without overlap.
export function positionNativeBlocks(column, { blocks, width, height }) {
    const children = [...column.children];
    const ordered = width > 0 && height > 0 && blocks.length && children.length === blocks.length &&
        blocks.every((block, i) => ((block.type === 'text' && !block.kind) || (block.type === 'image' && !block.beside) || block.type === 'rule') &&
            block.bbox && (!i || block.bbox.y0 >= blocks[i - 1].bbox.y1));
    column.classList.toggle('pdf-source-spacing', !!ordered);
    column.style.removeProperty('grid-template-rows');
    if (!ordered) return;

    const tracks = [];
    const contents = children.some(element => element.classList.contains('pdf-contents-entry'));
    let previous = 0;
    for (const [i, block] of blocks.entries()) {
        const { x0, y0, x1, y1 } = block.bbox;
        const gap = Math.max(0, y0 - previous);
        // Each contents entry already occupies a full line, with the reader's own line height.
        const minimum = !contents && block.space ? `min(${block.space}lh, ${100 * gap / height}dvh)` : '0px';
        tracks.push(`minmax(${minimum}, ${gap}fr)`, 'auto');
        const element = children[i];
        element.style.removeProperty('padding-top');
        if (block.type === 'rule') element.style.removeProperty('margin-top');
        element.style.gridRow = String(tracks.length);
        previous = y1;
        // A text island (dedication, author, epigraph) has no surrounding column to infer alignment from.
        // Divide the horizontal room left over after wrapping in the ratio of its original margins.
        const right = width - x1;
        const separate = block.type === 'text' && !block.furniture && !block.align && blocks.every(other =>
            other === block || other.furniture || other.bbox.x1 <= x0 || other.bbox.x0 >= x1);
        if (separate && x0 > 0 && right > 0 && !block.dir && !block.preserveWhitespace) {
            const share = x0 / (x0 + right);
            element.style.setProperty('--pdf-inline-offset', `${100 * share}%`);
            element.classList.add('pdf-positioned-block');
        }
    }
    tracks.push(`minmax(0px, ${Math.max(0, height - previous)}fr)`);
    column.style.gridTemplateRows = tracks.join(' ');
}

/** Return reflowable DOM. Reader CSS owns user family, base size, and color. Formulas of a reader text-layer PDF
 * (math blocks and runs, LaTeX) are drawn by `renderMath(latex, display, fontScale)`; without it their LaTeX shows. */
export function renderNativePdfBlocks(blocks, targetDocument = globalThis.document, { onNavigate, assetUrl = url => url, renderMath = null,
    plain = targetDocument?.getElementById?.('book-content')?.dataset.pdfFormat === 'plain' } = {}) {
    const text = targetDocument.createElement('div');
    text.className = 'pdf-native-text';
    const math = (latex, display, fontScale) => {
        if (renderMath) return renderMath(latex, display, fontScale);
        const source = targetDocument.createElement('code');
        source.className = 'pdf-math-source';
        source.dataset.latex = latex;
        source.dataset.display = String(display);
        source.textContent = latex;
        return source;
    };
    const placedMaths = blocks.filter(block => block.type === 'math' && block.placed);
    // A picture's side text goes in a column beside it (`beside` blocks after it).
    let side = null, sideLeft = 0;
    const into = () => sideLeft > 0 ? (sideLeft -= 1, side) : text;
    // The blank rows the source leaves above a block, in the reader's own rows (padding: margins would collapse into
    // the paragraph spacing instead of adding to it).
    const spaced = (element, block) => {
        if (block.space) element.style.paddingTop = `${block.space}lh`;
        return element;
    };
    for (const block of blocks) {
        if (block.kind === 'page') {
            const makePage = isPlain => {
                let page;
                if (isPlain) page = renderPlainPage(block, placedMaths, targetDocument, assetUrl, math, equationNumber);
                else {
                    page = renderPlacedPage(block, targetDocument, assetUrl);
                    for (const item of placedMaths) {
                        const equation = targetDocument.createElement('div');
                        equation.className = 'pdf-equation';
                        equation.appendChild(math(item.latex, true, 1));
                        if (item.label) equation.appendChild(equationNumber(item.label));
                        const { width } = page.pageSize;
                        place(equation, item.bbox, page.pageSize, false);
                        equation.style.fontSize = ((item.bbox.y1 - item.bbox.y0) / width * 100 / 1.4).toFixed(3) + 'cqw';
                        page.formulas.push([equation, (item.bbox.x1 - item.bbox.x0) / width, (item.bbox.y1 - item.bbox.y0) / width]);
                        page.appendChild(equation);
                        page.observer?.observe(equation);
                    }
                }
                page.setPlain = nextPlain => {
                    if (Boolean(nextPlain) === Boolean(isPlain)) return page;
                    page.observer?.disconnect();
                    for (const box of page.querySelectorAll('.pdf-plain-picture, .pdf-plain-box')) box.observer?.disconnect();
                    const next = makePage(Boolean(nextPlain));
                    page.replaceWith(next);
                    return next;
                };
                return page;
            };
            text.appendChild(makePage(Boolean(plain)));
            continue;
        }
        if (block.type === 'math') {
            if (block.placed) continue;
            const equation = targetDocument.createElement('div');
            equation.className = 'pdf-equation';
            equation.appendChild(math(block.latex, true, 1));
            if (block.label) equation.appendChild(equationNumber(block.label));
            text.appendChild(spaced(equation, block));
            continue;
        }
        if (block.type === 'rule') {
            const rule = targetDocument.createElement('hr');
            rule.className = 'pdf-source-rule';
            rule.setAttribute('aria-hidden', 'true');
            const frame = block.column ? { x0: block.column.x0, width: block.column.x1 - block.column.x0 } : block.pageWidth > 0 ? { x0: 0, width: block.pageWidth } : null;
            if (frame && frame.width > 0) {
                const share = Math.min(1, (block.bbox.x1 - block.bbox.x0) / frame.width);
                rule.style.width = (share * 100).toFixed(3) + '%';
                rule.style.marginLeft = (Math.max(0, Math.min(1 - share, (block.bbox.x0 - frame.x0) / frame.width)) * 100).toFixed(3) + '%';
            }
            if (block.space) rule.style.marginTop = `${block.space}lh`;
            text.appendChild(rule);
            continue;
        }
        if (block.type === 'image') {
            const figure = targetDocument.createElement('figure');
            figure.className = 'pdf-figure';
            // Its share of the text column (of the page when the column is unknown): a figure as wide as the text is as
            // wide as the reading text, and stands where it stood beside it.
            const frame = block.column ? { x0: block.column.x0, width: block.column.x1 - block.column.x0 } : block.pageWidth > 0 ? { x0: 0, width: block.pageWidth } : null;
            if (frame) {
                const share = Math.min(1, block.width / frame.width);
                figure.style.width = share * 100 + '%';
                if (!block.beside) figure.style.marginLeft = Math.max(0, Math.min(1 - share, (block.bbox.x0 - frame.x0) / frame.width)) * 100 + '%';
            }
            const graphic = targetDocument.createElement('img');
            graphic.src = assetUrl(block.imageUrl);
            graphic.width = block.width;
            graphic.height = block.height;
            graphic.alt = block.alt;
            figure.appendChild(graphic);
            // Its labels (a table's cells, a diagram's names) over the picture, unseen: selected word by word and
            // copied row by row instead of the picture's alternative text. A scale's bare numbers (three or more evenly
            // spaced values: an axis, a thermometer) are not read aloud; a table's are.
            if (block.words?.length) {
                graphic.alt = '';
                const bare = word => !/\p{L}/u.test(word.text);
                const values = [...new Set(block.words.filter(bare).map(word => parseFloat(word.text.replace(/[^\d.-]/gu, ''))).filter(Number.isFinite))].sort((a, b) => a - b);
                const scale = values.some((value, k) => k >= 2 && Math.abs((value - values[k - 1]) - (values[k - 1] - values[k - 2])) <= 1e-9 * Math.max(1, Math.abs(value)));
                const words = targetDocument.createElement('div');
                words.className = 'pdf-figure-words';
                windowWords(words, block.words, block.bbox, targetDocument, word => ({ art: true, hidden: scale && bare(word) }));
                figure.appendChild(words);
            }
            if (block.beside) {
                const row = targetDocument.createElement('div');
                row.className = `pdf-figure-row pdf-figure-text-${block.side}`;
                side = targetDocument.createElement('div');
                side.className = 'pdf-figure-side';
                sideLeft = block.beside;
                row.append(figure, side);
                text.appendChild(spaced(row, block));
            } else text.appendChild(spaced(figure, block));
            continue;
        }
        const paragraph = targetDocument.createElement('p');
        paragraph.className = block.furniture ? 'pdf-text-block pdf-native-furniture' : 'pdf-text-block';
        if (block.furniture) {
            paragraph.setAttribute('aria-hidden', 'true');
            const overflow = targetDocument.createElement('span');
            overflow.className = 'pdf-placed-overflow';
            paragraph.appendChild(overflow);
        } else {
            paragraph.dataset.ttsText = block.text;
        }
        if (block.indented) paragraph.classList.add('pdf-text-indented');
        if (block.align === 'center') paragraph.classList.add('pdf-text-centered');
        if (block.align === 'right') paragraph.classList.add('pdf-text-right');
        // A display formula read as text (no LaTeX): its rows as in the source, centred, its number beside it.
        if (block.kind === 'formula') paragraph.classList.add('pdf-formula-text');
        if (block.dir === 'rtl') paragraph.dir = 'rtl';
        if (block.preserveWhitespace) paragraph.dataset.preserveWhitespace = 'true';
        const contents = block.runs.some(run => run.tocNumber);
        const title = contents ? targetDocument.createElement('span') : paragraph;
        const number = contents ? targetDocument.createElement('span') : null;
        if (contents) {
            paragraph.classList.add('pdf-contents-entry');
            paragraph.append(title, number);
        }
        for (const run of block.runs) {
            if (run.type === 'math') {
                paragraph.appendChild(math(run.latex, false, run.fontScale));
                continue;
            }
            const span = targetDocument.createElement('span');
            span.style.fontSize = run.fontScale + 'em';
            if (run.fontFamily) span.style.fontFamily = run.fontFamily;
            if (run.fontStyle) span.style.fontStyle = run.fontStyle;
            if (run.fontWeight !== undefined) span.style.fontWeight = String(run.fontWeight);
            if (run.fontName) span.dataset.sourceFont = run.fontName;
            span.textContent = run.text;
            if (run.script) span.classList.add(run.script === 'sub' ? 'pdf-subscript' : 'pdf-superscript');
            const parent = run.tocNumber ? number : title;
            const link = run.link;
            if (link) {
                const anchor = targetDocument.createElement('a');
                anchor.className = 'pdf-source-link';
                if (link.page !== undefined) {
                    anchor.dataset.pdfPage = String(link.page);
                    anchor.href = pageHref(link.page, targetDocument.defaultView?.location?.href);
                    if (onNavigate) anchor.addEventListener('click', event => {
                        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                        event.preventDefault();
                        onNavigate(link.page, event);
                    });
                } else {
                    anchor.href = link.url;
                    anchor.target = '_blank';
                    anchor.rel = 'noopener noreferrer';
                }
                anchor.appendChild(span);
                parent.appendChild(anchor);
            } else parent.appendChild(span);
        }
        if (block.label) paragraph.appendChild(equationNumber(block.label));
        into().appendChild(spaced(paragraph, block));
    }
    return text;

    function equationNumber(label) {
        const number = targetDocument.createElement('span');
        number.className = 'pdf-equation-number';
        number.textContent = label;
        return number;
    }
}
