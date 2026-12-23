// The bookmark ("ayraç"): the reader taps the sentence to continue from. It is stored
// as the sentence's first source character and length in its section, like reading
// positions, and drawn with a CSS highlight that never changes the book's DOM (Edge
// Read Aloud and the app speech player keep their text nodes).
import { readerTextRange, readerText, READER_BLOCKS, READER_UI_SKIP, bookTextNodes, caretFromPoint } from './reader-link-history.js';

// Caret APIs may name an element and a child index instead of a text node.
function textPosition(node, offset) {
    if (!node) return null;
    if (node.nodeType === Node.TEXT_NODE) return { node, offset: Math.min(offset, node.length) };
    const child = node.childNodes[Math.min(offset, node.childNodes.length - 1)];
    if (!child) return null;
    if (child.nodeType === Node.TEXT_NODE) return { node: child, offset: 0 };
    const first = bookTextNodes(child)[0];
    return first ? { node: first, offset: 0 } : null;
}

function sentences(text, locale) {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        try {
            return Array.from(new Intl.Segmenter(locale, { granularity: 'sentence' }).segment(text),
                part => ({ start: part.index, end: part.index + part.segment.length }));
        } catch { /* An unknown locale: split by punctuation below. */ }
    }
    const parts = [];
    let start = 0;
    for (const match of text.matchAll(/[.!?…]+["'”’»)\]]*\s+/g)) {
        const end = match.index + match[0].length;
        parts.push({ start, end });
        start = end;
    }
    if (start < text.length) parts.push({ start, end: text.length });
    return parts;
}

// The sentence around a text position, within its paragraph (or other block).
export function sentenceAt(root, node, offset) {
    const position = textPosition(node, offset);
    if (!position || !root.contains(position.node) || position.node.parentElement.closest(READER_UI_SKIP)) return null;
    const block = position.node.parentElement.closest(READER_BLOCKS);
    const scope = block && root.contains(block) ? block : root;
    const nodes = bookTextNodes(scope);
    const starts = [];
    let text = '';
    let target = -1;
    for (const textNode of nodes) {
        if (textNode === position.node) target = text.length + position.offset;
        starts.push(text.length);
        text += textNode.data;
    }
    if (target < 0 || !text.trim()) return null;
    const locale = position.node.parentElement.closest('[lang]')?.lang || root.ownerDocument.documentElement.lang || 'tr';
    const parts = sentences(text, locale);
    // A tap on the space after a sentence belongs to that sentence.
    let part = parts.find(candidate => target < candidate.end) || parts.at(-1);
    if (!text.slice(part.start, part.end).trim()) part = parts.findLast(candidate => candidate.end <= part.start && text.slice(candidate.start, candidate.end).trim()) || part;
    let { start, end } = part;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (start >= end) return null;
    const at = (index, closing) => {
        for (let i = nodes.length - 1; i >= 0; i--) {
            if (closing ? starts[i] < index : starts[i] <= index) return { node: nodes[i], offset: index - starts[i] };
        }
        return { node: nodes[0], offset: 0 };
    };
    const first = at(start, false);
    const last = at(end, true);
    const range = root.ownerDocument.createRange();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset);
    return { range, text: text.slice(start, end) };
}

// The bookmarked sentence in its mounted root. Its first characters confirm the place:
// when the page's text changed (e.g. OCR replaced a PDF's own text), the nearest copy
// of the sentence is used instead.
export function bookmarkRange(root, bookmark) {
    if (!root || !bookmark?.anchor) return null;
    let char = bookmark.anchor.char;
    const probe = (bookmark.excerpt || '').slice(0, 48);
    if (probe) {
        const text = readerText(root);
        if (text.slice(char, char + probe.length) !== probe) {
            let best = -1;
            for (let index = text.indexOf(probe); index >= 0; index = text.indexOf(probe, index + 1)) {
                if (best < 0 || Math.abs(index - char) < Math.abs(best - char)) best = index;
            }
            if (best >= 0) char = best;
        }
    }
    const range = readerTextRange(root, char, bookmark.length || 1);
    return range ? { range, char } : null;
}

export function excerptOf(text) {
    return text.slice(0, 160);
}

export function setReaderHighlight(document, name, range, priority = 0) {
    const view = document.defaultView;
    if (!view.CSS?.highlights || !view.Highlight) return false;
    if (!range) {
        view.CSS.highlights.delete(name);
        return true;
    }
    const highlight = new view.Highlight(range);
    highlight.priority = priority;
    view.CSS.highlights.set(name, highlight);
    return true;
}

/**
 * Placement mode: the next tap or click on book text picks the sentence.
 * onPick({ node, offset } | null): null asks for the first visible sentence (Enter key).
 */
export function createBookmarkPicker({ content, bar, cancelButton, onPick, onCancel }) {
    let active = false;
    function stop() {
        if (!active) return;
        active = false;
        bar.hidden = true;
        document.body.classList.remove('bookmark-placing');
    }
    function start() {
        active = true;
        bar.hidden = false;
        document.body.classList.add('bookmark-placing');
    }
    // Capture before links, the page-turn handlers and the top-bar toggle.
    content.addEventListener('click', event => {
        if (!active) return;
        event.preventDefault();
        event.stopPropagation();
        const ignored = content.dataset.pdfLayout === 'original-only'
            ? '.pdf-image-footer, .pdf-render-status, .pdf-link-layer, .pdf-source-furniture, [data-reader-ui]'
            : '.pdf-page-image-column, .pdf-native-furniture, .pdf-placed-furniture, .pdf-plain-furniture, [data-reader-ui]';
        if (event.target.closest(ignored)) return;
        const caret = caretFromPoint(content.ownerDocument, event.clientX, event.clientY);
        if (caret && content.contains(caret.node)) onPick(caret);
    }, true);
    document.addEventListener('keydown', event => {
        if (!active || event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopImmediatePropagation();
            stop();
            onCancel?.();
        } else if (event.key === 'Enter' && !event.target.closest('button, a, input, select, textarea')) {
            event.preventDefault();
            onPick(null);
        }
    }, true);
    cancelButton.addEventListener('click', () => {
        stop();
        onCancel?.();
    });
    return { start, stop, get active() { return active; } };
}
