import { onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { revealReaderObjectTarget } from './epub-object-view.js';

// Link excursions belong to the open book, independently of normal page turns.
export function createReaderLinkHistory({ toast, settingsButton, settingsGroup, capture, restore, onReturn }) {
    const entries = [];
    let timer;
    let generation = 0;
    let busy = false;

    const hasContentsJump = () => entries.some(entry => entry.fromContents);

    function hideToast() {
        clearTimeout(timer);
        if (toast.contains(document.activeElement)) document.getElementById('settings-toggle').focus();
        toast.hidden = true;
    }

    function update() {
        const position = entries.at(-1)?.position;
        settingsGroup.hidden = !position;
        toast.disabled = settingsButton.disabled = busy;
        if (!position) { hideToast(); return; }
        const page = position.globalPage ? ' · ' + t('common.page', { page: position.globalPage }) : '';
        const label = hasContentsJump() ? toast.dataset.pageLabel : toast.dataset.readingLabel;
        toast.querySelector('span').textContent = label + page;
        settingsButton.querySelector('span').textContent = t('reader.returnBeforeLink') + page;
    }

    async function follow(action, { fromContents = false } = {}) {
        if (busy) return false;
        const position = capture();
        if (!position) return false;
        const token = generation;
        busy = true;
        update();
        try {
            if (!await action() || token !== generation) return false;
            entries.push({ position, fromContents });
            clearTimeout(timer);
            toast.hidden = false;
            if (!hasContentsJump()) timer = setTimeout(hideToast, 5000);
            return true;
        } finally {
            if (token === generation) { busy = false; update(); }
        }
    }

    async function back() {
        const position = entries.at(-1)?.position;
        if (!position || busy) return;
        const token = generation;
        busy = true;
        update();
        try {
            onReturn();
            if (await restore(position) && token === generation) {
                entries.pop();
                if (!hasContentsJump()) hideToast();
            }
        } finally {
            if (token === generation) { busy = false; update(); }
        }
    }

    toast.addEventListener('click', back);
    settingsButton.addEventListener('click', back);
    onLocaleChange(update);

    return { follow, clear() { generation++; busy = false; entries.length = 0; hideToast(); update(); } };
}

export const READER_BLOCKS = 'p, li, dd, dt, blockquote, pre, figcaption, td, th, h1, h2, h3, h4, h5, h6, div';
export const READER_UI_SKIP = 'style, script, [data-reader-ui]';

// The text position under a screen point.
export function caretFromPoint(document, x, y) {
    if (document.caretPositionFromPoint) {
        const position = document.caretPositionFromPoint(x, y);
        if (position?.offsetNode) return { node: position.offsetNode, offset: position.offset };
    }
    if (document.caretRangeFromPoint) {
        const range = document.caretRangeFromPoint(x, y);
        if (range) return { node: range.startContainer, offset: range.startOffset };
    }
    return null;
}

// Character offsets over every text node stay put when Edge Read Aloud splits
// nodes around its spans and normalizes them again.
export function bookTextNodes(root) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node; (node = walker.nextNode());) {
        if (!node.parentElement?.closest(READER_UI_SKIP)) nodes.push(node);
    }
    return nodes;
}

export function readingBounds(viewport, paged, { scrollTop = 0 } = {}) {
    const view = viewport.ownerDocument.defaultView || globalThis;
    const rect = viewport.getBoundingClientRect();
    const bottom = paged ? Math.min(view.innerHeight, rect.bottom) : view.innerHeight;
    return {
        left: Math.max(0, rect.left),
        right: Math.min(view.innerWidth, rect.right),
        top: paged ? Math.max(0, rect.top) : Math.min(scrollTop, bottom),
        bottom
    };
}

// Store a source character rather than a pixel scroll offset or reflowed page number.
export function captureReaderTextAnchor(root, viewport, paged) {
    if (!root) return null;
    const bounds = readingBounds(viewport, paged, { scrollTop: 80 });
    const visible = rect => rect.right > bounds.left + 1 && rect.left < bounds.right - 1 &&
        rect.bottom > bounds.top && rect.top < bounds.bottom;
    const range = root.ownerDocument.createRange();
    let char = 0;
    for (const node of bookTextNodes(root)) {
        const start = char;
        char += node.length;
        if (!node.textContent.trim()) continue;
        const objectViewport = node.parentElement.closest('.reader-object-viewport, .pdf-original-viewport');
        const objectBounds = objectViewport?.getBoundingClientRect();
        const visibleHere = rect => visible(rect) && (!objectBounds || rect.right > objectBounds.left &&
            rect.left < objectBounds.right && rect.bottom > objectBounds.top && rect.top < objectBounds.bottom);
        range.selectNodeContents(node);
        if (!Array.from(range.getClientRects()).some(visibleHere)) continue;
        for (let offset = 0; offset < node.length; offset++) {
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            const rect = range.getBoundingClientRect();
            if (visibleHere(rect)) return { char: start + offset, top: rect.top - bounds.top, paged };
        }
    }
    return null;
}

// The anchor of a point in root's text, e.g. the word Edge Read Aloud speaks.
export function readerTextAnchorAt(root, node, offset, paged) {
    let char = 0;
    for (const text of bookTextNodes(root)) {
        if (text === node) return { char: char + offset, top: 0, paged };
        char += text.length;
    }
    return null;
}

// A source text range given by root characters, e.g. a bookmarked sentence.
export function readerTextRange(root, char, length) {
    if (!root || !Number.isSafeInteger(char) || char < 0) return null;
    const range = root.ownerDocument.createRange();
    let offset = 0;
    let started = false;
    const end = char + Math.max(1, length);
    for (const node of bookTextNodes(root)) {
        const next = offset + node.length;
        if (!started && char < next) {
            range.setStart(node, char - offset);
            started = true;
        }
        if (started && end <= next) {
            range.setEnd(node, end - offset);
            return range;
        }
        offset = next;
    }
    if (!started) return null;
    range.setEnd(root, root.childNodes.length);
    return range;
}

// The root's whole source text, in the same characters as anchors count them.
export function readerText(root) {
    return root ? bookTextNodes(root).map(node => node.data).join('') : '';
}

function normalizeForMap(source, stripSpaces = false) {
    let text = '';
    const map = [];
    let space = -1;
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (/\s/.test(ch)) {
            if (!stripSpaces && text && space < 0) space = i;
        } else {
            if (!stripSpaces && space >= 0) {
                text += ' ';
                map.push(space);
                space = -1;
            }
            const lower = ch.toLowerCase();
            text += lower;
            for (let k = 0; k < lower.length; k++) map.push(i);
        }
    }
    return { text, map };
}

function findNearestSnippet(fromNorm, fromChar, toNorm, toLength, windows) {
    if (!fromNorm.text.length || !toNorm.text.length) return -1;
    let anchor = fromNorm.map.findIndex(pos => pos >= fromChar);
    if (anchor < 0) anchor = fromNorm.text.length;
    const fraction = anchor / fromNorm.text.length;
    const expected = Math.round(fraction * toNorm.text.length);
    for (const [size, centered] of windows) {
        const len = Math.min(size, fromNorm.text.length);
        if (len < 4 && len < fromNorm.text.length) continue;
        const rawStart = centered ? anchor - (len >> 1) : anchor;
        const start = Math.max(0, Math.min(rawStart, fromNorm.text.length - len));
        const delta = anchor - start;
        const snippet = fromNorm.text.slice(start, start + len);
        if (!snippet.trim()) continue;
        let best = -1;
        let bestDist = Infinity;
        for (let idx = toNorm.text.indexOf(snippet); idx >= 0; idx = toNorm.text.indexOf(snippet, idx + 1)) {
            const candidate = idx + delta;
            const dist = Math.abs(candidate - expected);
            if (dist < bestDist) {
                bestDist = dist;
                best = candidate;
            }
        }
        if (best >= 0) {
            if (best >= toNorm.map.length) return toLength;
            return toNorm.map[Math.max(0, best)];
        }
    }
    return -1;
}

// Map a character offset in `fromRoot` to the matching character offset in `toRoot`
// (e.g. between a PDF's source text layer and its canonical flow text).
export function mapTextOffset(fromRoot, fromChar, toRoot) {
    if (!fromRoot || !toRoot) return 0;
    const fromText = readerText(fromRoot);
    const toText = readerText(toRoot);
    if (!fromText.length || !toText.length) return 0;
    const char = Number.isFinite(fromChar) ? Math.max(0, Math.min(Math.floor(fromChar), fromText.length)) : 0;
    if (fromRoot === toRoot) return char;
    const fromNorm = normalizeForMap(fromText, false);
    const toNorm = normalizeForMap(toText, false);
    let mapped = findNearestSnippet(fromNorm, char, toNorm, toText.length, [[44, false], [32, false], [20, false], [24, true]]);
    if (mapped >= 0) return mapped;
    const fromCompact = normalizeForMap(fromText, true);
    const toCompact = normalizeForMap(toText, true);
    mapped = findNearestSnippet(fromCompact, char, toCompact, toText.length, [[36, false], [24, false], [14, false], [20, true]]);
    if (mapped >= 0) return mapped;
    if (char >= fromText.length) return toText.length;
    return Math.max(0, Math.min(toText.length - 1, Math.round((char / fromText.length) * toText.length)));
}

// The word at or after an anchor, while its text is mounted.
export function readerTextAnchorWord(root, anchor) {
    const range = root && anchor ? anchorRange(root, anchor) : null;
    return range && wordFrom(range.startContainer, range.startOffset);
}

export function viewportColumn(target, viewport) {
    if (!target || !viewport?.clientWidth) return null;
    const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : target;
    return Math.max(0, Math.floor((rect.left - viewport.getBoundingClientRect().left + viewport.scrollLeft) / viewport.clientWidth));
}

// Edge Read Aloud wraps the spoken word and line in msreadout-* spans. While it
// speaks (or is paused), that word is the reading position, not the page start.
export function speechHighlight(root) {
    return root?.querySelector('.msreadout-word-highlight') || root?.querySelector('.msreadout-line-highlight') || null;
}

export function speechHighlightColumn(root, viewport) {
    const spoken = speechHighlight(root);
    return spoken ? viewportColumn(spoken, viewport) : null;
}

// Edge exposes no events, so its highlight spans are the only signal. Each spoken
// word gets a new span; a pause keeps the last one in place. The first highlight
// after none is fresh: Edge started reading.
export function watchSpeechHighlight(document, onHighlight) {
    let last = null;
    const observer = new document.defaultView.MutationObserver(() => {
        const highlight = speechHighlight(document);
        if (highlight === last) return;
        const fresh = !last;
        last = highlight;
        if (highlight) onHighlight(highlight, fresh);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
}

// True when no book text precedes the highlight inside container, i.e. Edge began
// at the container's first readable text instead of a point the reader chose.
export function speechStartsContainer(container, highlight, isBookText = () => true) {
    const walker = container.ownerDocument.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
        if (highlight.contains(node)) return true;
        if (node.textContent.trim() && !node.parentElement?.closest(READER_UI_SKIP) && isBookText(node)) return false;
    }
    return false;
}

// Where Edge reads, as a text offset in its block: Edge's spans come and go
// around the word and are normalized away, but the block's text never changes.
export function speechPosition(highlight) {
    const block = highlight.closest(READER_BLOCKS) || highlight.parentElement;
    const range = highlight.ownerDocument.createRange();
    range.setStart(block, 0);
    range.setEndBefore(highlight);
    return { block, offset: range.toString().length };
}

// The word at a speechPosition while its block is still mounted.
export function speechPositionWord(position) {
    if (!position?.block.isConnected) return null;
    const walker = position.block.ownerDocument.createTreeWalker(position.block, NodeFilter.SHOW_TEXT);
    let remaining = position.offset;
    for (let node; (node = walker.nextNode());) {
        if (remaining < node.length) return wordFrom(node, remaining);
        remaining -= node.length;
    }
    return null;
}

function wordFrom(node, offset) {
    const match = Array.from(node.textContent.matchAll(/\S+/g)).find(word => word.index + word[0].length > offset);
    if (!match) return null;
    const range = node.ownerDocument.createRange();
    range.setStart(node, match.index);
    range.setEnd(node, match.index + match[0].length);
    return range;
}

// Edge reads forward and its paragraph buttons step to a neighbouring block; a move
// backwards over book text means Edge started over from its default point.
export function speechRestarted(previous, highlight) {
    if (!previous?.block.isConnected) return true;
    const block = highlight.closest(READER_BLOCKS) || highlight.parentElement;
    if (block === previous.block || block.contains(previous.block) || previous.block.contains(block)) return false;
    if (previous.block.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) return false;
    const range = block.ownerDocument.createRange();
    range.setStartAfter(block);
    range.setEndBefore(previous.block);
    return !!range.toString().trim();
}

function within(rect, box) {
    return rect.width > 0 && rect.height > 0 && rect.left >= box.left - 1 &&
        rect.right <= box.right + 1 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
}

export function rangeWithin(range, bounds) {
    return within(range.getBoundingClientRect(), bounds);
}

// A word fully inside bounds and not covered by reader chrome: Edge hit-tests
// the spoken word too and scrolls a covered one back into view. When `scope` is
// given, multi-node words spanning inline children inside `scope` are accepted.
export function wordOnScreen(range, bounds, scope = null) {
    const rect = range.getBoundingClientRect();
    if (!within(rect, bounds)) return false;
    const parent = range.startContainer.parentElement;
    for (let ancestor = parent; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor.matches('.reader-object-viewport, .pdf-original-viewport, [data-text-zoomed] .pdf-page-text') &&
            !within(rect, ancestor.getBoundingClientRect())) return false;
    }
    const hit = parent.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit) return false;
    if (parent.contains(hit) || hit.contains(range.startContainer) || (scope && scope.contains(hit))) return true;
    // (Another word of the same see-through text layer covers nothing: a PDF's text layer spans lie over one another,
    // an OCR'd cover's wide logo word over its title, and each word under one was taken for hidden, the page scrolled.)
    const layer = parent.closest('.textLayer');
    return Boolean(layer) && hit.closest('.textLayer') === layer;
}

// The first word on screen, i.e. the first word of the first fully visible line.
export function firstVisibleWord(roots, bounds) {
    const document = roots.find(Boolean)?.ownerDocument;
    if (!document) return null;
    const range = document.createRange();
    const touches = rect => rect.right > bounds.left && rect.left < bounds.right && rect.bottom > bounds.top && rect.top < bounds.bottom;
    for (const root of roots) {
        if (!root || !touches(root.getBoundingClientRect())) continue;
        for (const node of bookTextNodes(root)) {
            if (!node.textContent.trim() || node.parentElement.closest('[aria-hidden="true"]')) continue;
            range.selectNodeContents(node);
            if (!Array.from(range.getClientRects()).some(touches)) continue;
            for (const match of node.textContent.matchAll(/\S+/g)) {
                range.setStart(node, match.index);
                range.setEnd(node, match.index + match[0].length);
                if (wordOnScreen(range, bounds)) return range.cloneRange();
            }
        }
    }
    return null;
}

// The first word below the screen's top, in reading order: where reading goes on from a screen of blank rows.
export function nextWordBelow(roots, bounds) {
    const document = roots.find(Boolean)?.ownerDocument;
    if (!document) return null;
    const range = document.createRange();
    for (const root of roots) {
        if (!root || root.getBoundingClientRect().bottom <= bounds.top) continue;
        for (const node of bookTextNodes(root)) {
            if (!node.textContent.trim() || node.parentElement.closest('[aria-hidden="true"]')) continue;
            for (const match of node.textContent.matchAll(/\S+/g)) {
                range.setStart(node, match.index);
                range.setEnd(node, match.index + match[0].length);
                const rect = range.getBoundingClientRect();
                if (rect.height > 0 && rect.top >= bounds.top && rect.right > bounds.left && rect.left < bounds.right) return range.cloneRange();
            }
        }
    }
    return null;
}

// Edge Read Aloud moves to text selected while it plays and then clears the
// selection itself; never leave a stray selection when it does not take it.
export function selectForSpeech(range) {
    const selection = range.startContainer.ownerDocument.getSelection();
    const text = range.toString();
    selection.removeAllRanges();
    selection.addRange(range);
    setTimeout(() => {
        if (selection.rangeCount && !selection.isCollapsed && selection.toString() === text) selection.removeAllRanges();
    }, 2000);
}

function anchorRange(root, anchor) {
    let node = null;
    let offset = anchor.char;
    if (offset === undefined) return null;
    for (const text of bookTextNodes(root)) {
        if (offset < text.length) { node = text; break; }
        offset -= text.length;
    }
    if (!node?.length) return null;
    const range = root.ownerDocument.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    return range;
}

function anchorPoint(viewport, paged, anchor) {
    return readingBounds(viewport, paged, { scrollTop: 80 }).top + (anchor.paged === paged ? anchor.top : 0);
}

// How far restoreReaderTextAnchor would scroll to show the anchor again.
export function readerTextAnchorShift(root, viewport, paged, anchor) {
    const range = root && anchor ? anchorRange(root, anchor) : null;
    return range ? range.getBoundingClientRect().top - anchorPoint(viewport, paged, anchor) : null;
}

export function restoreReaderTextAnchor(root, viewport, paged, columned, anchor) {
    if (!root || !anchor) return null;
    const range = anchorRange(root, anchor);
    if (!range) return null;
    revealReaderObjectTarget(range.startContainer);
    const rect = range.getBoundingClientRect();
    if (columned) return viewportColumn(rect, viewport);
    const scroller = paged ? viewport : window;
    scroller.scrollBy({ top: rect.top - anchorPoint(viewport, paged, anchor), behavior: 'instant' });
    return null;
}
