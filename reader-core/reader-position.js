// Reading positions across devices. Every saved position carries a revision; a device
// writes on top of the revision it last saw. A device that has not seen the newest
// revision (another device read further meanwhile) may only move the position forward,
// unless the reader explicitly went somewhere (contents, page jump, link, bookmark).
// The browser and the Local/VPS server share these rules.

import { t } from '../frontend/src/i18n/index.js';

const DEVICE_KINDS = ['phone', 'tablet', 'desktop'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

// The place in the book independent of screen, font and paging: the section (EPUB
// chapter, PDF page index, 0 for an HTML book), the source character in it when known,
// and the fraction of the section as a fallback.
function normalizeLocator(locator) {
    if (!locator || typeof locator !== 'object') return null;
    if (!count(locator.section)) return null;
    return {
        section: locator.section,
        char: count(locator.char) ? locator.char : null,
        ratio: finite(locator.ratio) ? Math.max(0, Math.min(1, locator.ratio)) : null
    };
}

// Negative when a lies before b, positive after it, 0 at the same place, null if unknown.
export function compareLocators(a, b) {
    a = normalizeLocator(a);
    b = normalizeLocator(b);
    if (!a || !b) return null;
    if (a.section !== b.section) return a.section - b.section;
    if (a.char !== null && b.char !== null) return a.char - b.char;
    if (a.ratio !== null && b.ratio !== null) return Math.abs(a.ratio - b.ratio) < 1e-6 ? 0 : a.ratio - b.ratio;
    return 0;
}

export function cleanDevice(device) {
    if (!device || typeof device !== 'object') return null;
    const id = typeof device.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(device.id) ? device.id : null;
    if (!id) return null;
    return {
        id,
        kind: DEVICE_KINDS.includes(device.kind) ? device.kind : 'desktop',
        label: typeof device.label === 'string' ? device.label.slice(0, 80) : ''
    };
}

// sync = { base: revision the device showed (null after opening another place),
//          intent: 'read' (page turns, scrolling, speech) | 'navigate' (explicit), device }
export function cleanSync(sync) {
    if (!sync || typeof sync !== 'object') return null;
    return {
        base: Number.isSafeInteger(sync.base) && sync.base >= 0 ? sync.base : null,
        intent: sync.intent === 'navigate' ? 'navigate' : 'read',
        device: cleanDevice(sync.device)
    };
}

export function positionRevision(stored) {
    const revision = Number(stored?.positionRevision);
    return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

// Whether a progress write may replace the stored position.
export function progressVerdict(stored, incoming, sync) {
    sync = cleanSync(sync);
    if (!sync) return { accept: false, reason: 'missing-sync' };
    if (sync.base === positionRevision(stored)) return { accept: true, reason: 'current' };
    if (sync.intent === 'navigate') return { accept: true, reason: 'navigate' };
    const order = compareLocators(incoming?.readerPosition?.locator, stored?.readerPosition?.locator);
    if (order === null || order >= 0) return { accept: true, reason: 'ahead' };
    return { accept: false, reason: 'behind' };
}

// The fields that describe where a book was last read, for a conflict reply or a refresh.
export function storedPosition(book) {
    return {
        readerPosition: book?.readerPosition ?? null,
        progress: book?.progress ?? 0,
        pageIndex: book?.pageIndex ?? null,
        positionRevision: positionRevision(book),
        positionUpdatedAt: finite(book?.positionUpdatedAt) ? book.positionUpdatedAt : null,
        positionDevice: cleanDevice(book?.positionDevice),
        bookmark: book?.bookmark ?? null
    };
}

function cleanAnchor(anchor) {
    if (!anchor || typeof anchor !== 'object' || !count(anchor.char)) return null;
    return { char: anchor.char, top: finite(anchor.top) ? anchor.top : 0, paged: anchor.paged === true };
}

// A bookmark marks one sentence: where it starts in its section and how long it is.
export function cleanBookmark(bookmark) {
    if (bookmark === null) return null;
    if (!bookmark || typeof bookmark !== 'object') throw new TypeError(t('bookErrors.badBookmark'));
    const anchor = cleanAnchor(bookmark.anchor);
    const locator = normalizeLocator(bookmark.locator);
    if (!anchor || !locator || !count(bookmark.chapterIndex) || !count(bookmark.localPage)) throw new TypeError(t('bookErrors.badBookmarkPlace'));
    const text = value => typeof value === 'string' ? value : '';
    return {
        chapterIndex: bookmark.chapterIndex,
        localPage: bookmark.localPage,
        globalPage: Number.isSafeInteger(bookmark.globalPage) && bookmark.globalPage > 0 ? bookmark.globalPage : bookmark.localPage + 1,
        scrollRatio: finite(bookmark.scrollRatio) ? Math.max(0, Math.min(1, bookmark.scrollRatio)) : 0,
        layoutKey: text(bookmark.layoutKey).slice(0, 4000),
        readingMode: bookmark.readingMode === 'paged' ? 'paged' : 'scroll',
        anchor,
        length: Number.isSafeInteger(bookmark.length) ? Math.max(1, Math.min(20000, bookmark.length)) : 1,
        excerpt: text(bookmark.excerpt).slice(0, 400),
        textSource: bookmark.textSource === 'native' ? 'native' : null,
        locator,
        createdAt: finite(bookmark.createdAt) ? bookmark.createdAt : Date.now(),
        device: cleanDevice(bookmark.device)
    };
}
