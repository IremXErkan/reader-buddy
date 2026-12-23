// The Local and VPS reader uses the same Node server API. Its adapter owns accounts,
// persistence and PDF page text. Layout, navigation and reading tools live here.
import { getLocale, live, localeTag, onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { enableBackdropClose, installObjectView, revealReaderObjectTarget } from './epub-object-view.js';
import { createEpubPagination } from './epub-pagination.js';
import {
    createFontMetricIdentity, computeLayoutKey, settleSectionContent, loadEpubSpineFromResources,
    makeStandaloneHtmlSection, pageTexts, measureOffscreenPages
} from './reader-book-layout.js';
import {
    RESOURCE_BASE, hydrateVisibleAssets, bookErrorMessage
} from './book-resources.js';
import { createUploadQueue } from './upload-queue.js';
import { loadPdfOutline, renderPdfToc } from './pdf-outline.js';
import { createPdfLayoutView } from './pdf-layout-view.js';
import { installPageTurns } from './page-turn.js';
import { createReaderTts } from './reader-tts.js';
import { createCloudSpeech } from './reader-cloud-speech.js';
import { updateReaderToc } from './reader-toc.js';
import { createBookSearch, foldQuery, pdfSearchText, searchText } from './reader-search.js';
import {
    createReaderLinkHistory, captureReaderTextAnchor, restoreReaderTextAnchor, readerTextAnchorShift,
    readerTextAnchorAt, readerTextAnchorWord, readerText, readerTextRange, mapTextOffset, readingBounds, speechHighlight,
    speechHighlightColumn, watchSpeechHighlight, speechStartsContainer, speechPosition, speechPositionWord,
    speechRestarted, rangeWithin, wordOnScreen, firstVisibleWord, nextWordBelow, selectForSpeech, viewportColumn
} from './reader-link-history.js';
import {
    BASE_SETTINGS, deviceName, kindLabel, readerDevice, loadDeviceSettings, loadDeviceDefaults,
    saveDeviceSettings, saveDeviceDefaults
} from './reader-device.js';
import { compareLocators, positionRevision, progressVerdict, storedPosition } from './reader-position.js';
import { sentenceAt, bookmarkRange, excerptOf, setReaderHighlight, createBookmarkPicker } from './reader-bookmark.js';
import { createLibraryNotes, createReaderNotes } from './reader-notes.js';
import { installAuthForm } from './reader-auth.js';
import { createBookEditor } from './reader-book-edit.js';
import { askConfirm } from './reader-confirm.js';
import { createLibraryCards, latestReadingBook, librarySearchText } from './reader-library-cards.js';
import { createTextMenu } from './reader-text-menu.js';
import { LIBRARY_BOOK_TYPES, canClassifyLibraryBook } from './book-metadata.js';

const PAGE_CACHE_PREFIX = 'edgeReaderPages:';
const APP_TITLE = 'Ink Reader';

const THEMES = {
    original: { isOriginalTheme: true },
    dark: { bgColor: '#181818', containerBg: '#333333', textColor: '#cca922', isOriginalTheme: false },
    light: { bgColor: '#e0e0e0', containerBg: '#f9f9f9', textColor: '#222222', isOriginalTheme: false },
    sepia: { bgColor: '#e4dcc8', containerBg: '#f4ecd8', textColor: '#5b4636', isOriginalTheme: false },
    oled: { bgColor: '#000000', containerBg: '#0a0a0a', textColor: '#d1d1d1', isOriginalTheme: false }
};

// The orange button's icon and label in each state of the app speech player.
const SPEECH_BUTTON = {
    idle: ['fa-headphones', 'reader.readAloud'],
    playing: ['fa-pause', 'app.speechPause'],
    paused: ['fa-play', 'app.speechResume']
};

function sectionTextRoot(section) {
    return section ? section.querySelector('.pdf-page-text') || section : null;
}

function sectionScrollRatio(section, top = 80, max = 0.999999) {
    return Math.max(0, Math.min(max, (top - section.getBoundingClientRect().top) / Math.max(1, section.offsetHeight)));
}

function openSidebar(sidebar) {
    sidebar.classList.add('open');
    sidebar.setAttribute('aria-hidden', 'false');
}

function closeSidebar(sidebar) {
    sidebar.classList.remove('open');
    sidebar.setAttribute('aria-hidden', 'true');
}

function timeAgo(time) {
    if (!time) return '';
    const minutes = Math.round((Date.now() - time) / 60000);
    if (minutes < 1) return t('time.now');
    if (minutes < 60) return t('time.minutes', { count: minutes });
    const hours = Math.round(minutes / 60);
    if (hours < 24) return t('time.hours', { count: hours });
    const days = Math.round(hours / 24);
    return days < 31 ? t('time.days', { count: days }) : new Date(time).toLocaleDateString(localeTag());
}

function describeDeviceWho(deviceOf, localDeviceId, fallback = '') {
    if (!deviceOf) return fallback;
    return deviceOf.id === localDeviceId ? t('device.thisDevice') : deviceName(deviceOf);
}

// --- Messages about other devices: bottom left, outside the speech and settings buttons ---
function createSyncNotice(syncNotice) {
    let timer = null;
    function hide() {
        clearTimeout(timer);
        syncNotice.hidden = true;
    }
    function show(message, actions = [], duration = 10000) {
        clearTimeout(timer);
        syncNotice.querySelector('.reader-sync-text').textContent = message;
        syncNotice.querySelector('.reader-sync-actions').replaceChildren(...actions.map(({ label, action }) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'mode-btn';
            button.textContent = label;
            button.addEventListener('click', () => {
                hide();
                void action();
            });
            return button;
        }));
        syncNotice.hidden = false;
        syncNotice.dataset.duration = String(duration);
        timer = setTimeout(hide, duration);
    }
    syncNotice.addEventListener('pointerenter', () => clearTimeout(timer));
    syncNotice.addEventListener('pointerleave', () => {
        clearTimeout(timer);
        if (!syncNotice.hidden) timer = setTimeout(hide, 4000);
    });
    syncNotice.querySelector('.reader-sync-close').addEventListener('click', hide);
    return { show, hide };
}

// --- Top bar: the book title, the way back to the library and page tools ---
// It covers the first lines of text, so it shows only when asked for: the mouse at
// the top edge, or a click or tap in the middle of the page, which toggles it. It
// hides when the mouse leaves it, on Escape, and when reading moves on.
function createNavBarController({ readerNav, readerNavStrip, bookViewport, isDragging }) {
    let hideTimer = null;
    let navScrollY = 0;
    let navBeforeClick = null;

    function show(open) {
        clearTimeout(hideTimer);
        readerNav.classList.toggle('open', open);
        navScrollY = window.scrollY;
    }
    function hideUnlessHovered() {
        if (readerNav.classList.contains('open') && !readerNav.matches(':hover') && !readerNavStrip.matches(':hover')) show(false);
    }
    readerNavStrip.addEventListener('pointerenter', () => show(true));
    readerNav.addEventListener('pointerenter', () => clearTimeout(hideTimer));
    for (const element of [readerNav, readerNavStrip]) {
        element.addEventListener('pointerleave', event => {
            if (event.pointerType !== 'mouse') return;
            // Leaves time to cross the gap between the strip and the bar.
            clearTimeout(hideTimer);
            hideTimer = setTimeout(hideUnlessHovered, 400);
        });
    }
    bookViewport.addEventListener('click', event => {
        if (isDragging() || event.detail > 1 || event.defaultPrevented ||
            event.target.closest('a,button,input,select,[role="separator"],[data-pdf-layout]:not([data-pdf-layout="original-only"]) .pdf-page-image-column,.pdf-image-footer,.pdf-original-zoom-bar,.pdf-render-status,.pdf-link-layer,.reader-object-shell,.reader-object-dialog') ||
            window.getSelection().toString()) return;
        const rect = bookViewport.getBoundingClientRect();
        const wide = rect.width > window.innerWidth;
        const x = wide ? event.clientX : event.clientX - rect.left;
        const width = wide ? window.innerWidth : rect.width;
        // Clicks and taps never turn pages; the middle of the page toggles the top bar.
        if (x < width * 0.25 || x > width * 0.75) return;
        navBeforeClick = readerNav.classList.contains('open');
        show(!navBeforeClick);
    });
    // A double click selects a word: undo its first click's toggle.
    bookViewport.addEventListener('dblclick', () => {
        if (navBeforeClick !== null) show(navBeforeClick);
        navBeforeClick = null;
    });
    return {
        show,
        hideUnlessHovered,
        isOpen: () => readerNav.classList.contains('open'),
        scrolled: scrollY => { if (Math.abs(scrollY - navScrollY) > 60) hideUnlessHovered(); }
    };
}

// The orange button starts, pauses and resumes reading. Its settings open above it
// while the mouse is over the button or the panel, after a long press on a touch
// screen, or when keyboard focus reaches them.
function createSpeechPanelController({ toggle, panel, selects, onOpen, onActivate }) {
    let timer = null;
    let longPress = null;
    let pressOpened = false;
    let selectByPointer = false;

    function setOpen(open) {
        clearTimeout(timer);
        if (open && !panel.classList.contains('open')) onOpen();
        panel.classList.toggle('open', open);
        toggle.setAttribute('aria-expanded', String(open));
    }
    // A focused dropdown keeps the panel: its list lies outside the panel while it is open.
    function inUse() {
        const focused = document.activeElement;
        const inside = !!focused && (panel.contains(focused) || focused === toggle);
        return panel.matches(':hover') || toggle.matches(':hover') ||
            (inside && (focused.matches(':focus-visible') || focused.localName === 'select'));
    }
    function closeSoon() {
        clearTimeout(timer);
        timer = setTimeout(() => { if (!inUse()) setOpen(false); }, 400);
    }
    for (const element of [toggle, panel]) {
        element.addEventListener('pointerenter', event => { if (event.pointerType !== 'touch') setOpen(true); });
        element.addEventListener('pointerleave', event => { if (event.pointerType !== 'touch') closeSoon(); });
        element.addEventListener('focusin', event => { if (event.target.matches(':focus-visible')) setOpen(true); });
        element.addEventListener('focusout', closeSoon);
    }
    // A choice made with the mouse releases the dropdown, so leaving the panel closes it.
    for (const select of selects) {
        select.addEventListener('pointerdown', () => { selectByPointer = true; });
        select.addEventListener('change', () => {
            if (selectByPointer) select.blur();
            selectByPointer = false;
        });
    }
    toggle.addEventListener('pointerdown', event => {
        pressOpened = false;
        if (event.pointerType !== 'touch') return;
        clearTimeout(longPress);
        longPress = setTimeout(() => {
            pressOpened = true;
            setOpen(true);
        }, 500);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
        toggle.addEventListener(type, () => clearTimeout(longPress));
    }
    toggle.addEventListener('contextmenu', event => event.preventDefault());
    toggle.addEventListener('click', () => {
        // The long press only opened the settings.
        if (pressOpened) {
            pressOpened = false;
            return;
        }
        onActivate();
    });
    document.addEventListener('pointerdown', event => {
        if (event.pointerType !== 'touch' || !panel.classList.contains('open') ||
            panel.contains(event.target) || toggle.contains(event.target)) return;
        setOpen(false);
    });
    return { setOpen };
}

/**
 * Start the reader once the page's DOM exists.
 *
 * platform = {
 *   mode: 'local' | 'vps',
 *   auth: null, or { onChange(callback(user | null)), signIn(email, password), signUp(email, password), signOut() },
 *   ownerKey(): the signed-in account's key, 'local_user' without accounts, or null when signed out,
 *   userLabel(): the account name shown in the library header,
 *   listBooks(): books, newest first; loadBook?(id): the book's latest record (another device's position); removeBook(book);
 *       updateBook?(book, { title, cover: File (a new cover) | null (no cover) | undefined (kept) }): the card's "…" editor,
 *   loadOrder?(), saveOrder?({ librarySort, libraryOrder }): the account's library order; without them it stays on the device,
 *   search?(book, query, signal): Kitapta ara on a server (Local/VPS): async iterable of { total, scanned, hits } and
 *       { done: { withText, capped } } (local/book-search.js); without it the browser reads every section (Hosting),
 *   speech?: the reader's TTS API voices (Local/VPS): { voices(): [{ name, locale }], stream(text, voiceName, rate, signal):
 *       async iterable of { audio: Uint8Array } and { word: { charIndex, offset (ms) } } as they arrive },
 *       a PDF's text-layer PDF (editionKind 'text-layer') and EPUB (editionKind 'epub') are books of their own with editionOf = the PDF's id,
 *   textLayer: null, or the text of PDFs (text-less PDF -> text-layer PDF -> EPUB): { status(pdfBook): { jobs, edition, capabilities, source, epub },
 *       request(pdfBook, { tier, place, pages: 'all' | '3' | '2-5', language?: 'auto' | 'tur' | 'tur+eng', regenerate }): { job, jobs, edition },
 *       cancel(pdfBook, jobId?), clear(pdfBook), epub(pdfBook): the up-to-date EPUB record, download(edition, fileName) }; jobs make the
 *       text of chosen pages at tier low | mid | high (Tesseract's language: capabilities.languages, default 'auto'); the text-layer
 *       PDF's textLayer is { pages, totalPages, tierTitle, languages, words, unverifiedWords, pageQuality },
 *   saveProgress(id, data, ownerKey, sync): { revision, updatedAt }; a write the account's newer position
 *       rejects (reader-position.js) throws an error with code 'position-conflict' and the stored `position`;
 *   saveBookmark(id, bookmark | null, ownerKey); progressDelay (ms),
 *   assetUrl(url): an URL the browser may load for a book asset (cover, original PDF),
 *   uploadBook(file, context): the upload-queue runner,
 *   openResources(book, signal): EPUB/HTMLZ resources,
 *   fetchHtml(book, signal): a standalone HTML book's source,
 *   openPdf(book, { signal, onError }): { document, task? },
 *   createChat?({context, onAccounts}): personal assistant for this account and reading position.
 *   createWiki?({readPages, connect}): the library wiki, with the reader's actual offscreen page measurements.
 *   createPdfText(reader): { open(book): { textless: no page has text }, createSection(page), mount(section, state), dispose(section, state),
 *       pageChanged(), layoutChanged(), release() }
 * }
 * Returns { showAuthError(message) } for an adapter that signs a closed account out.
 */
export function startReaderApp(platform) {
    const byId = id => document.getElementById(id);

    // --- DOM ---
    const libraryView = byId('library-view');
    const libraryTabs = byId('library-tabs');
    const readerView = byId('reader-view');
    const libraryGrid = byId('library-grid');
    const librarySort = byId('library-sort');
    const libraryControls = byId('library-shelf-controls');
    const libraryTypeFilter = byId('library-type-filter');
    const libraryTypeEmpty = byId('library-type-empty');
    const libraryToRead = byId('library-to-read');
    const libraryToReadEmpty = byId('library-to-read-empty');
    const libraryShelfFilter = byId('library-shelf-filter');
    const libraryShelfOptions = [...libraryShelfFilter.options];
    const libraryShelfToggle = byId('library-shelf-toggle');
    const libraryShelfDelete = byId('library-shelf-delete');
    const libraryNotice = byId('library-notice');
    const libraryShelfForm = byId('library-shelf-form');
    const libraryShelfName = byId('library-shelf-name');
    const libraryShelfStatus = byId('library-shelf-status');
    const libraryShelfEmpty = byId('library-shelf-empty');
    const librarySearch = byId('library-search');
    const librarySearchClear = byId('library-search-clear');
    const librarySearchEmpty = byId('library-search-empty');
    const libraryViewButtons = [...byId('library-view-switch').querySelectorAll('button')];
    const libraryClassify = byId('library-classify');
    const libraryClassifyStatus = byId('library-classify-status');
    const libraryResume = byId('library-resume');
    const libraryCount = byId('library-count');
    const libraryEmpty = byId('library-empty');
    const fileInput = byId('book-upload');
    const loadingOverlay = byId('loading-overlay');
    const loadingText = byId('loading-text');
    const authModal = byId('auth-modal');
    const authForm = byId('auth-form');
    const userEmailDisplay = byId('user-email-display');
    const logoutBtn = byId('logout-btn');
    const bookContent = byId('book-content');
    const readerNav = byId('reader-nav');
    const currentBookTitle = byId('current-book-title');
    const bookViewport = byId('book-viewport');
    const pagedPrevBtn = byId('paged-prev-btn');
    const pagedNextBtn = byId('paged-next-btn');
    const pagedIndicator = byId('paged-indicator');
    const pagedPageText = byId('paged-page-text');
    const modeScrollBtn = byId('mode-scroll-btn');
    const modePagedBtn = byId('mode-paged-btn');
    const pdfFormatPlacedBtn = byId('pdf-format-placed-btn');
    const pdfFormatPlainBtn = byId('pdf-format-plain-btn');
    const textAlignButtons = [...document.querySelectorAll('#text-align-setting [data-text-align]')];
    const originalPdfSetting = byId('original-pdf-setting');
    const openOriginalPdf = byId('open-original-pdf');
    const pdfLayoutSelect = byId('pdf-layout');
    const openPageJumpBtn = byId('open-page-jump');
    const pageJumpModal = byId('page-jump-modal');
    const pageJumpClose = byId('page-jump-close');
    const pageJumpInput = byId('page-jump-input');
    const pageJumpSlider = byId('page-jump-slider');
    const pageJumpSubmit = byId('page-jump-submit');
    const pageJumpStatus = byId('page-jump-status');
    const jumpTotalPages = byId('jump-total-pages');
    const progressBar = byId('progress-bar');
    const tocToggle = byId('toc-toggle');
    const tocSidebar = byId('toc-sidebar');
    const tocClose = byId('toc-close');
    const tocList = byId('toc-list');
    const searchBar = byId('book-search-bar');
    const settingsToggle = byId('settings-toggle');
    const settingsSidebar = byId('settings-sidebar');
    const settingsClose = byId('settings-close');
    const deleteBookBtn = byId('delete-book-btn');
    const saveDefaultSettingsBtn = byId('save-default-settings-btn');
    const resetSettingsBtn = byId('reset-settings-btn');
    const bookmarkModal = byId('bookmark-modal');
    const bookmarkCurrent = byId('bookmark-current');
    const bookmarkSavedGo = byId('bookmark-saved-go');

    // --- Reader state ---
    let globalLibrary = [];
    let currentBookId = null;
    let currentBookType = null;
    let epubSpine = [];
    let currentChapterIndex = 0;
    let localPagedIndex = 0;
    let currentGlobalPage = 1;
    let totalBookPages = 0;
    let currentPdfDoc = null;
    let currentPdfOutline = null;   // null while it loads
    let pdfReadingAnchor = null;
    const pdfPageStates = new Map();
    let currentPdfPage = 1;
    let totalPdfPages = 0;
    let isNavigatingPage = false;
    let navigationWaiters = [];
    function setNavigatingPage(busy) {
        isNavigatingPage = busy;
        if (!busy && navigationWaiters.length) {
            const waiters = navigationWaiters;
            navigationWaiters = [];
            for (const resolve of waiters) resolve();
        }
    }
    const waitNavigationIdle = () => isNavigatingPage
        ? new Promise(resolve => navigationWaiters.push(resolve))
        : Promise.resolve();
    let scrollWindowBusy = false;
    let scrollWindowAgain = false;
    // A book session; every asynchronous step checks it before touching the reader.
    let session = 0;
    let locationVersion = 0;
    let sessionAbort = new AbortController();
    let paginationAbort = new AbortController();
    let paginationPromise = Promise.resolve();
    let paginationFailed = false;
    let layoutKey = '';
    let epubPagination = createEpubPagination();
    let layoutTimer = null;
    let layoutPosition = null;
    let layoutGeneration = 0;
    let settledPosition = null;
    // The text shown at the last page change while the layout was consistent: a resize may come while
    // a reflow is still being counted (no settled position yet), when the screen already shows the
    // new columns at the old page index (a phone's address bar showing and hiding moved pages on).
    let lastShownPosition = null;
    let settleTimer = null;
    let scrollSaveTimeout = null;
    let pendingProgress = null;
    let progressWrite = Promise.resolve();
    let speechSection = null;
    // The last word Edge read outside a default start: where Play should resume.
    let speechResume = null;
    let speechRedirected = false;
    // Whether the paged page shows the word Edge reads, or read before closing its bar.
    let speechInView = false;
    // The text a paged restore brought back. Its reflowed page may begin earlier, so
    // positions keep this text until the page turns instead of drifting back a page.
    let keptAnchor = null;
    // window.scrollY as of the last scroll event: Edge's own jump has not reached it yet.
    let lastScrollY = 0;
    let pagedAlignTimer = null;
    let readerTts = null;
    let ttsPosition = null;
    let ttsInView = false;
    let speechBlockViewer = null;
    let htmlSource = '';
    let bookResources = null;
    let htmlResourceUrl = null;
    let visibleAssetFrame = null;
    let disposeObjectView = null;

    const fontMetrics = createFontMetricIdentity(bookContent);
    const syncNotice = createSyncNotice(byId('reader-sync-toast'));
    const navBar = createNavBarController({
        readerNav,
        readerNavStrip: byId('reader-nav-hit-area'),
        bookViewport,
        isDragging: () => pdfLayoutView.isDragging
    });

    const readerViewBounds = (paged, scrollTop = 0) => readingBounds(bookViewport, paged, { scrollTop });
    const getLayoutKey = () => computeLayoutKey(currentSettings, bookResources, fontMetrics);
    const chapterCountOf = index => currentBookType === 'epub' ? epubSpine[index].pageCount || 1 : totalBookPages || 1;
    const bookRecord = id => globalLibrary.find(book => book.id === id) || null;

    function isOriginalPdfLayout() {
        return currentBookType === 'pdf' && currentSettings.pdfLayout === 'original-only';
    }

    function sourceTextRoot(section) {
        if (!section) return null;
        return pdfPageStates.get(section)?.viewer?.textLayerRoot || section.querySelector('.pdf-source-text .textLayer') || null;
    }

    function activeTextRoot(section) {
        if (!section) return null;
        return isOriginalPdfLayout() ? sourceTextRoot(section) || sectionTextRoot(section) : sectionTextRoot(section);
    }

    function flowAnchorFrom(section, root, char, paged) {
        const flowRoot = sectionTextRoot(section);
        let mapped = char;
        if (currentBookType === 'pdf' && root && flowRoot && root !== flowRoot && readerText(flowRoot).trim()) {
            mapped = mapTextOffset(root, char, flowRoot);
        }
        return { char: mapped, top: 0, paged };
    }

    function activeAnchorFrom(section, flowChar) {
        const flowRoot = sectionTextRoot(section);
        const activeRoot = activeTextRoot(section);
        if (isOriginalPdfLayout() && flowRoot && activeRoot && activeRoot !== flowRoot &&
            readerText(flowRoot).trim() && readerText(activeRoot).trim()) {
            return mapTextOffset(flowRoot, flowChar, activeRoot);
        }
        return flowChar;
    }

    function activeAnchor(section, anchor) {
        if (!anchor || anchor.char === undefined) return anchor;
        return { ...anchor, char: activeAnchorFrom(section, anchor.char) };
    }

    function revealOriginalPdfRange(range, { line = 0.2 } = {}) {
        const viewport = range?.startContainer?.parentElement?.closest?.('.pdf-original-viewport');
        if (!viewport) return false;
        const paged = currentSettings.readingMode === 'paged';
        let rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) return false;
        let moved = false;
        const innerY = viewport.scrollHeight > viewport.clientHeight + 1;
        const innerX = viewport.scrollWidth > viewport.clientWidth + 1;
        if (innerY || innerX) {
            const viewRect = viewport.getBoundingClientRect();
            const padY = Math.min(48, Math.max(16, viewRect.height * line));
            let dy = 0;
            if (innerY && (rect.top < viewRect.top + 8 || rect.bottom > viewRect.bottom - 8)) {
                dy = rect.top - (viewRect.top + padY);
            }
            let dx = 0;
            if (innerX && (rect.left < viewRect.left + 8 || rect.right > viewRect.right - 8)) {
                dx = rect.left - (viewRect.left + Math.min(32, viewRect.width * 0.1));
            }
            if (Math.abs(dy) > 1 || Math.abs(dx) > 1) {
                viewport.scrollBy({ left: dx, top: dy, behavior: 'instant' });
                moved = true;
                rect = range.getBoundingClientRect();
            }
        }
        const outer = readerViewBounds(paged);
        const outerPadY = Math.min(120, Math.max(24, (outer.bottom - outer.top) * line));
        let outerDy = 0;
        if (rect.top < outer.top + 8 || rect.bottom > outer.bottom - 8) {
            outerDy = rect.top - (outer.top + outerPadY);
        }
        let outerDx = 0;
        if (!paged && document.documentElement.scrollWidth > window.innerWidth + 1 &&
            (rect.left < 8 || rect.right > window.innerWidth - 8)) {
            outerDx = rect.left - Math.min(48, window.innerWidth * 0.1);
        }
        if (Math.abs(outerDy) > 1 || Math.abs(outerDx) > 1) {
            if (paged) bookViewport.scrollBy({ left: 0, top: outerDy, behavior: 'instant' });
            else window.scrollBy({ left: outerDx, top: outerDy, behavior: 'instant' });
            moved = true;
        }
        if (moved) {
            const section = viewport.closest('#book-content > section');
            pdfPageStates.get(section)?.viewer?.schedule?.();
        }
        return true;
    }

    // Explicit viewport intersection also works for horizontal CSS columns.
    // Offscreen pagination frames only contain dimension-preserving placeholders.
    function loadVisibleAssets() {
        if (visibleAssetFrame) return;
        visibleAssetFrame = requestAnimationFrame(() => {
            visibleAssetFrame = null;
            if (!bookResources) return;
            const bounds = currentSettings.readingMode === 'paged'
                ? bookViewport.getBoundingClientRect() : { left: 0, right: innerWidth, top: 0, bottom: innerHeight };
            hydrateVisibleAssets(bookResources, bookContent, bounds, error => {
                pagedIndicator.title = t('app.imageFailed', { error: bookErrorMessage(error) });
                console.warn(error);
            });
        });
    }

    function showLoading(text) {
        loadingText.textContent = text;
        loadingOverlay.style.display = 'flex';
    }
    function hideLoading() {
        loadingOverlay.style.display = 'none';
    }

    // --- Settings: stored per browser/device in cookies (reader-device.js) ---
    const device = readerDevice();
    const deviceInfo = { id: device.id, kind: device.kind, label: device.label };
    live(byId('device-settings-label'), 'textContent', () => deviceName(device));
    let defaultSettings = loadDeviceDefaults(device.kind);
    let currentSettings = loadDeviceSettings(device.kind);

    // A PDF without text has nothing to show beside its pages: it opens as the original alone. The device's own layout
    // waits here meanwhile, and a layout picked in such a book is for that visit only.
    let devicePdfLayout = null;
    function deviceSettings() {
        return devicePdfLayout === null ? currentSettings : { ...currentSettings, pdfLayout: devicePdfLayout };
    }
    function showTextlessPdf(textless) {
        if (devicePdfLayout !== null) currentSettings.pdfLayout = devicePdfLayout;
        devicePdfLayout = textless ? currentSettings.pdfLayout : null;
        if (textless) currentSettings.pdfLayout = 'original-only';
        pdfLayoutSelect.value = currentSettings.pdfLayout;
    }

    function storeSettings() {
        saveDeviceSettings({ ...deviceSettings(), language: getLocale() });
    }

    const settingControls = [
        ['bgColor', 'bg-color-picker'], ['containerBg', 'container-bg-picker'], ['textColor', 'text-color-picker'],
        ['fontFamily', 'font-family-select', 'change'],
        ['fontSize', 'font-size-slider', 'input', 'font-size-val', 'px'],
        ['lineHeight', 'line-height-slider', 'input', 'line-height-val', ''],
        ['maxWidth', 'max-width-slider', 'input', 'max-width-val', 'px'],
        ['sidePadding', 'side-padding-slider', 'input', 'side-padding-val', 'px'],
        ['paragraphSpacing', 'paragraph-spacing-slider', 'input', 'paragraph-spacing-val', 'em']
    ].map(([key, id, event = 'input', valueId = null, unit = '']) =>
        ({ key, input: byId(id), event, output: valueId && byId(valueId), unit }));

    const pdfLayoutView = createPdfLayoutView({
        root: bookContent, getSettings: () => currentSettings,
        getDocument: () => currentPdfDoc, getCurrentPage: () => currentPdfPage,
        getTotalPages: () => totalPdfPages, getStates: () => pdfPageStates,
        captureAnchor: capturePdfReadingAnchor, restoreAnchor: restorePdfReadingAnchor,
        onNavigate: page => linkHistory.follow(() => explicitly(() => goToPage(page))),
        onPageJump: () => openPageJumpModal(),
        onSettingsChange: () => storeSettings(),
        onInteraction: ({ type }) => {
            if (['drag-end', 'keyboard', 'zoom'].includes(type)) {
                pdfReadingAnchor = capturePdfReadingAnchor();
                if (currentBookId) saveCurrentProgress();
                if (type === 'zoom' && currentSettings.readingMode === 'scroll') void updateScrollWindow();
            }
        }
    });

    async function finishOriginalLayoutTransition({ savedLink, savedTts, willBeOriginal, saveProgress }) {
        const token = session;
        if (!currentBookId || currentBookType !== 'pdf') return;
        const sectionIndex = savedTts?.sectionIndex ?? (savedLink ? savedLink.localPage : currentPdfPage - 1);
        const section = bookContent.querySelector(':scope > section[data-index="' + sectionIndex + '"]')
            || bookContent.querySelector('.pdf-page[data-page-index="' + currentPdfPage + '"]');
        if (willBeOriginal && section) {
            await pdfPageStates.get(section)?.viewer?.ready;
            if (token !== session || !isOriginalPdfLayout()) return;
        }
        if (section?.isConnected) {
            if (savedLink?.anchor) {
                if (willBeOriginal) {
                    const root = activeTextRoot(section);
                    const mapped = activeAnchor(section, savedLink.anchor);
                    const range = root ? readerTextRange(root, mapped.char, 1) : null;
                    if (range) revealOriginalPdfRange(range);
                } else {
                    restoreReaderTextAnchor(sectionTextRoot(section), bookViewport,
                        currentSettings.readingMode === 'paged', false, savedLink.anchor);
                }
            }
            pdfReadingAnchor = capturePdfReadingAnchor();
        }
        refreshBookmarkHighlight();
        bookSearch.refresh();
        if (readerTts?.active) {
            let targetRange = null;
            if (section?.isConnected) {
                const flowChar = savedTts?.anchor?.char ?? savedLink?.anchor?.char;
                const root = activeTextRoot(section);
                if (root && Number.isSafeInteger(flowChar)) {
                    targetRange = readerTextRange(root, activeAnchorFrom(section, flowChar), 1);
                }
            }
            readerTts.remap(targetRange);
        } else {
            readerTts?.layoutChanged();
        }
        if (saveProgress && currentBookId) saveCurrentProgress();
        if (currentSettings.readingMode === 'scroll') void updateScrollWindow();
    }

    function saveSettings({ saveProgress = false } = {}) {
        if (currentBookType === 'pdf') {
            const prevLayout = bookContent.dataset.pdfLayout;
            const wasOriginal = prevLayout === 'original-only';
            const willBeOriginal = currentSettings.pdfLayout === 'original-only';
            if (prevLayout && wasOriginal !== willBeOriginal) {
                const nextLayout = currentSettings.pdfLayout;
                currentSettings.pdfLayout = prevLayout;
                const savedLink = captureLinkPosition();
                const savedTts = readerTts?.active ? ttsPosition : null;
                currentSettings.pdfLayout = nextLayout;
                storeSettings();
                applySettings();
                pdfText.layoutChanged();
                void finishOriginalLayoutTransition({ savedLink, savedTts, willBeOriginal, saveProgress });
                return;
            }
            const anchor = capturePdfReadingAnchor();
            storeSettings();
            applySettings();
            restorePdfReadingAnchor(anchor);
            restoreTtsTextAnchor();
            readerTts?.layoutChanged();
            if (saveProgress && currentBookId) saveCurrentProgress();
            return;
        }
        const textPosition = ttsLinkPosition(captureLinkPosition()) || captureLinkPosition();
        storeSettings();
        applySettings();
        if (textPosition && getLayoutKey() !== layoutKey) layoutPosition ||= textPosition;
        scheduleRepagination();
    }

    function applySettings() {
        const s = currentSettings;
        const root = document.documentElement.style;
        bookContent.dataset.themeOverride = String(!s.isOriginalTheme);
        root.setProperty('--bg-color', s.bgColor || BASE_SETTINGS.bgColor);
        if (!s.isOriginalTheme) {
            root.setProperty('--container-bg', s.containerBg);
            root.setProperty('--text-color', s.textColor);
        }
        root.setProperty('--font-size', s.fontSize + 'px');
        root.setProperty('--line-height', s.lineHeight);
        bookContent.dataset.font = s.fontFamily === 'original' ? 'original' : 'custom';
        if (s.fontFamily !== 'original') root.setProperty('--font-family', s.fontFamily);
        bookContent.dataset.lineHeight = 'custom';
        root.setProperty('--max-width', s.maxWidth + 'px');
        root.setProperty('--side-padding', s.sidePadding + 'px');
        root.setProperty('--paragraph-spacing', s.paragraphSpacing + 'em');
        const paged = s.readingMode === 'paged';
        const plain = s.pdfFormat === 'plain';
        bookContent.dataset.pdfFormat = plain ? 'plain' : 'placed';
        bookContent.dataset.textAlign = s.textAlign || 'source';
        for (const page of bookContent.querySelectorAll('.pdf-placed-page, .pdf-plain-page')) page.setPlain?.(plain);
        bookContent.classList.toggle('pdf-content', currentBookType === 'pdf');
        readerView.classList.toggle('paged-mode', paged);
        bookViewport.classList.toggle('pdf-paged-viewport', paged && currentBookType === 'pdf');
        if (!paged) bookViewport.scrollLeft = 0;
        pdfLayoutView.apply();
    }

    function updateUI() {
        for (const { key, input, output, unit } of settingControls) {
            input.value = currentSettings[key];
            if (output) output.textContent = currentSettings[key] + unit;
        }
        pdfLayoutSelect.value = currentSettings.pdfLayout;
        modeScrollBtn.classList.toggle('active', currentSettings.readingMode !== 'paged');
        modePagedBtn.classList.toggle('active', currentSettings.readingMode === 'paged');
        pdfFormatPlacedBtn?.classList.toggle('active', currentSettings.pdfFormat !== 'plain');
        pdfFormatPlainBtn?.classList.toggle('active', currentSettings.pdfFormat === 'plain');
        for (const button of textAlignButtons) {
            button.classList.toggle('active', button.dataset.textAlign === (currentSettings.textAlign || 'source'));
        }
    }

    async function setReadingMode(mode) {
        const position = currentBookType === 'pdf' ? null : ttsLinkPosition(captureLinkPosition()) || captureLinkPosition();
        const pdfAnchor = capturePdfReadingAnchor();
        currentSettings.readingMode = mode;
        storeSettings();
        applySettings();
        updateUI();
        if (!currentBookId) return;
        if (currentBookType === 'pdf') {
            const spoken = readerTts?.section();
            if (spoken) currentPdfPage = currentGlobalPage = Number(spoken.dataset.pageIndex);
            else if (pdfAnchor?.section) currentPdfPage = currentGlobalPage = Number(pdfAnchor.section.dataset.pageIndex);
            localPagedIndex = currentPdfPage - 1;
            updatePagedView();
            pdfLayoutView.apply();
            if (mode === 'paged') window.scrollTo({ top: 0, behavior: 'instant' });
            restorePdfReadingAnchor(pdfAnchor);
            restoreTtsTextAnchor();
            readerTts?.layoutChanged();
            saveCurrentProgress();
            if (mode === 'scroll') void updateScrollWindow();
            return;
        }
        if (position) await restoreLinkPosition(position, { followSpeech: true });
        else await navigate(() => showLocation(currentChapterIndex, localPagedIndex));
        readerTts?.layoutChanged();
        if (mode === 'scroll') updateScrollWindow();
    }

    function bindSettingsControls() {
        for (const { key, input, event, output, unit } of settingControls) {
            input.addEventListener(event, () => {
                currentSettings[key] = input.value;
                if (output) output.textContent = input.value + unit;
                saveSettings();
            });
        }
        pdfLayoutSelect.addEventListener('change', () => {
            currentSettings.pdfLayout = pdfLayoutSelect.value;
            saveSettings({ saveProgress: true });
        });
        for (const [button, format] of [[pdfFormatPlacedBtn, 'placed'], [pdfFormatPlainBtn, 'plain']]) {
            button?.addEventListener('click', () => {
                if ((currentSettings.pdfFormat || 'placed') === format) return;
                currentSettings.pdfFormat = format;
                updateUI();
                saveSettings();
            });
        }
        // Alignment: as in the book (a PDF's centred page, an EPUB's own CSS), or the reader's own for all its paragraphs.
        for (const button of textAlignButtons) {
            button.addEventListener('click', () => {
                if ((currentSettings.textAlign || 'source') === button.dataset.textAlign) return;
                currentSettings.textAlign = button.dataset.textAlign;
                updateUI();
                saveSettings();
            });
        }
        modeScrollBtn.addEventListener('click', () => { if (currentSettings.readingMode !== 'scroll') setReadingMode('scroll'); });
        modePagedBtn.addEventListener('click', () => { if (currentSettings.readingMode !== 'paged') setReadingMode('paged'); });
        for (const button of document.querySelectorAll('.theme-btn')) {
            button.addEventListener('click', () => {
                const theme = THEMES[button.dataset.theme];
                if (!theme) return;
                Object.assign(currentSettings, theme);
                updateUI();
                saveSettings();
            });
        }
        // Defaults stay in this browser's cookie: a phone's defaults never resize the desktop.
        live(saveDefaultSettingsBtn.querySelector('span'), 'textContent', () => t('app.saveDefaults', { device: kindLabel(device.kind) }));
        saveDefaultSettingsBtn.addEventListener('click', () => {
            if (!confirm(t('app.saveDefaultsConfirm'))) return;
            saveDeviceDefaults(deviceSettings());
            defaultSettings = loadDeviceDefaults(device.kind);
            alert(t('app.defaultsSaved'));
        });
        resetSettingsBtn.addEventListener('click', () => {
            if (!confirm(t('app.resetConfirm'))) return;
            const mode = defaultSettings.readingMode;
            const { readingMode, libraryView, librarySort, libraryOrder, characterStyle, characterSound } = currentSettings;
            const textless = devicePdfLayout !== null;
            devicePdfLayout = null;
            currentSettings = { ...defaultSettings, readingMode, libraryView, librarySort, libraryOrder, characterStyle, characterSound };
            if (textless) showTextlessPdf(true);
            updateUI();
            saveSettings();
            if (mode !== currentSettings.readingMode) void setReadingMode(mode);
        });
    }

    // --- Sidebars ---
    settingsToggle.addEventListener('click', () => {
        chat?.close();
        openSidebar(settingsSidebar);
        closeSidebar(tocSidebar);
    });
    settingsClose.addEventListener('click', () => closeSidebar(settingsSidebar));
    tocToggle.addEventListener('click', () => {
        chat?.close();
        updateCurrentToc()?.scrollIntoView({ block: 'nearest' });
        openSidebar(tocSidebar);
        closeSidebar(settingsSidebar);
        bookSearch.panelOpened();
    });
    tocClose.addEventListener('click', () => closeSidebar(tocSidebar));
    document.addEventListener('click', event => {
        if (!settingsSidebar.contains(event.target) && !settingsToggle.contains(event.target)) closeSidebar(settingsSidebar);
        // The find bar's list button opens the contents panel with the search results.
        if (!tocSidebar.contains(event.target) && !tocToggle.contains(event.target) && !searchBar.contains(event.target)) closeSidebar(tocSidebar);
    });

    // --- Accounts: signing in and creating an account are separate (reader-auth.js) ---
    const authControls = installAuthForm({
        auth: platform.auth, form: authForm, email: byId('auth-email'), password: byId('auth-password'),
        confirm: byId('auth-password-confirm'), submit: byId('auth-submit-btn'), error: byId('auth-error'),
        subtitle: byId('auth-subtitle'), question: byId('auth-mode-question'), toggle: byId('auth-mode-toggle')
    });

    logoutBtn.addEventListener('click', async () => {
        if (!platform.auth || !await askConfirm({ title: t('app.signOutConfirm'), action: t('common.signOut') })) return;
        const owner = platform.ownerKey();
        closeReader();
        uploadQueue.cancelOwner(owner);
        await platform.auth.signOut();
    });

    function showAccount(signedIn) {
        authModal.style.display = signedIn ? 'none' : 'flex';
        userEmailDisplay.textContent = signedIn ? platform.userLabel() : '';
        userEmailDisplay.style.display = signedIn ? 'inline-block' : 'none';
        logoutBtn.style.display = signedIn ? 'inline-flex' : 'none';
    }

    // --- Library ---
    async function loadLibrary({ quiet = false } = {}) {
        const owner = platform.ownerKey();
        if (!owner) return;
        const shelfRevision = libraryShelfRevision;
        if (!quiet) clearLibrary();
        // A quick library refresh never flashes the overlay.
        let overlay = false;
        const overlayTimer = quiet ? null : setTimeout(() => {
            overlay = true;
            showLoading(t('app.libraryLoading'));
        }, 250);
        try {
            await progressWrite;
            if (platform.ownerKey() !== owner) return;
            const [books, shelves, applyOrder] = await Promise.all([
                platform.listBooks(),
                platform.listShelves?.().catch(() => null),
                accountOrder()
            ]);
            if (platform.ownerKey() !== owner) return;
            if (shelves && shelfRevision === libraryShelfRevision) {
                libraryShelves = shelves;
                updateShelfOptions();
            }
            globalLibrary = books;
            applyOrder(books);
            await renderLibrary(books);
        } catch (error) {
            if (platform.ownerKey() !== owner) return;
            clearLibrary();
            console.error('Kütüphane yüklenemedi:', error);
            const message = document.createElement('p');
            message.className = 'library-message library-error';
            message.textContent = t('app.libraryFailed', { error: bookErrorMessage(error) });
            libraryGrid.replaceChildren(message);
        } finally {
            clearTimeout(overlayTimer);
            if (overlay && !currentBookId && opening === null) hideLoading();
        }
    }

    let libraryRender = 0;
    let libraryClassification = null;
    let libraryShelves = [];
    let libraryShelfRevision = 0;
    function clearLibrary() {
        libraryRender++;
        libraryGrid.replaceChildren();
        libraryResume.replaceChildren();
        libraryResume.hidden = libraryCount.hidden = libraryControls.hidden = libraryEmpty.hidden = libraryTypeEmpty.hidden = true;
        librarySearchEmpty.hidden = libraryClassify.hidden = libraryShelfEmpty.hidden = libraryToReadEmpty.hidden = true;
    }

    function filterLibrary() {
        const type = libraryTypeFilter.value;
        const shelf = libraryShelfFilter.value;
        const toReadOnly = libraryToRead.getAttribute('aria-pressed') === 'true';
        const terms = librarySearchText(librarySearch.value).split(' ').filter(Boolean);
        libraryGrid.dataset.searching = String(terms.length > 0);
        const cards = [...libraryGrid.querySelectorAll('.book-card')];
        let inScope = 0;
        let visible = 0;
        for (const card of cards) {
            const included = !toReadOnly || card.hasAttribute('data-to-read');
            if (included) inScope++;
            card.hidden = !included || (type !== 'all' && card.dataset.libraryType !== type) ||
                (shelf !== 'all' && card.dataset.libraryShelf !== shelf) ||
                !terms.every(term => card.dataset.librarySearch.includes(term));
            if (!card.hidden) visible++;
        }
        // A series heading stays only while one of its books is shown.
        for (const heading of libraryGrid.querySelectorAll('.library-series')) {
            const count = cards.filter(card => card.dataset.series === heading.dataset.series && !card.hidden).length;
            heading.hidden = !count;
            heading.lastElementChild.textContent = t('app.bookCount', { count });
        }
        libraryShelfDelete.hidden = !platform.deleteShelf || !libraryShelves.some(item => item.id === shelf);
        libraryResume.hidden = toReadOnly || !libraryResume.firstElementChild;
        libraryEmpty.hidden = toReadOnly || cards.length > 0;
        libraryToReadEmpty.hidden = !toReadOnly || inScope > 0;
        librarySearchClear.hidden = !librarySearch.value;
        libraryTypeEmpty.hidden = !inScope || visible > 0 || terms.length > 0 || shelf !== 'all';
        librarySearchEmpty.hidden = !inScope || visible > 0 || !terms.length;
        libraryShelfEmpty.hidden = !inScope || shelf === 'all' || visible > 0 || terms.length > 0;
        libraryCount.textContent = t('app.itemCount', { count: visible });
    }
    libraryToRead.addEventListener('click', () => {
        libraryToRead.setAttribute('aria-pressed', String(libraryToRead.getAttribute('aria-pressed') !== 'true'));
        filterLibrary();
    });
    libraryTypeFilter.addEventListener('change', filterLibrary);
    libraryShelfFilter.addEventListener('change', filterLibrary);
    librarySearch.addEventListener('input', filterLibrary);
    librarySearchClear.addEventListener('click', () => {
        librarySearch.value = '';
        filterLibrary();
        librarySearch.focus();
    });

    function updateShelfOptions() {
        const value = libraryShelfFilter.value;
        libraryShelfFilter.replaceChildren(...libraryShelfOptions, ...libraryShelves.map(shelf => new Option(shelf.name, shelf.id)));
        libraryShelfFilter.value = value;
        if (libraryShelfFilter.selectedIndex < 0) libraryShelfFilter.value = 'all';
        libraryShelfFilter.hidden = !libraryShelves.length;
    }

    // One short message at the bottom of the library, with at most one way to act on it.
    let noticeTimer = 0;
    function libraryNotify(text, label = '', action = null) {
        clearTimeout(noticeTimer);
        libraryNotice.hidden = !text;
        if (!text) return;
        const message = document.createElement('span');
        message.textContent = text;
        libraryNotice.replaceChildren(message);
        if (action) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.addEventListener('click', () => { libraryNotify(''); action(); });
            libraryNotice.append(button);
        }
        const close = () => {
            if (libraryNotice.matches(':hover, :focus-within')) noticeTimer = setTimeout(close, 2000);
            else libraryNotice.hidden = true;
        };
        noticeTimer = setTimeout(close, 9000);
    }

    libraryShelfDelete.addEventListener('click', async () => {
        const owner = platform.ownerKey();
        const shelf = libraryShelves.find(item => item.id === libraryShelfFilter.value);
        if (!owner || !shelf || !confirm(t('app.shelfDeleteConfirm', { name: shelf.name }))) return;
        libraryShelfDelete.disabled = true;
        try {
            await platform.deleteShelf(shelf.id);
            if (platform.ownerKey() !== owner) return;
            libraryShelfRevision++;
            libraryShelves = libraryShelves.filter(item => item.id !== shelf.id);
            for (const book of globalLibrary) if (book.libraryShelfId === shelf.id) book.libraryShelfId = null;
            updateShelfOptions();
            await renderLibrary(globalLibrary);
            libraryNotify(t('app.shelfDeleted', { name: shelf.name }));
        } catch (error) {
            if (platform.ownerKey() === owner) libraryNotify(bookErrorMessage(error));
        } finally {
            libraryShelfDelete.disabled = false;
        }
    });

    function showShelfForm(open) {
        libraryShelfToggle.setAttribute('aria-expanded', String(open));
        libraryShelfForm.hidden = !open;
        if (open) libraryShelfName.focus();
    }
    libraryShelfToggle.addEventListener('click', () => {
        libraryShelfStatus.textContent = '';
        showShelfForm(libraryShelfForm.hidden);
    });
    libraryShelfForm.addEventListener('submit', async event => {
        event.preventDefault();
        const owner = platform.ownerKey();
        const name = libraryShelfName.value.trim();
        if (!owner || !name || !platform.createShelf) return;
        const submit = libraryShelfForm.querySelector('[type="submit"]');
        submit.disabled = true;
        libraryShelfStatus.textContent = '';
        try {
            const shelf = await platform.createShelf(name);
            if (platform.ownerKey() !== owner) return;
            libraryShelfRevision++;
            libraryShelves = [...libraryShelves.filter(item => item.id !== shelf.id), shelf]
                .sort((a, b) => a.name.localeCompare(b.name, localeTag(), { numeric: true }));
            updateShelfOptions();
            showShelfForm(false);
            libraryShelfForm.reset();
            libraryShelfToggle.focus();
            libraryShelfStatus.textContent = t('app.shelfReady');
        } catch (error) {
            if (platform.ownerKey() === owner) libraryShelfStatus.textContent = bookErrorMessage(error);
        } finally {
            submit.disabled = false;
        }
    });

    function updateLibraryView() {
        const view = currentSettings.libraryView || 'covers';
        libraryGrid.dataset.view = view;
        for (const button of libraryViewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }

    for (const button of libraryViewButtons) {
        button.addEventListener('click', () => {
            const regroup = (currentSettings.libraryView === 'series') !== (button.dataset.view === 'series');
            currentSettings.libraryView = button.dataset.view;
            storeSettings();
            if (regroup) renderLibrary(globalLibrary);
            else updateLibraryView();
        });
    }

    libraryClassify.addEventListener('click', async () => {
        const owner = platform.ownerKey();
        if (!owner || libraryClassification || !platform.classifyLibrary) return;
        const controller = new AbortController();
        libraryClassification = controller;
        libraryClassify.disabled = true;
        libraryClassifyStatus.textContent = t('app.classifying');
        let total = 0;
        try {
            let remaining;
            do {
                const batch = await platform.classifyLibrary(controller.signal);
                if (controller.signal.aborted || platform.ownerKey() !== owner) return;
                total += batch.classified;
                remaining = batch.remaining;
                if (remaining && !batch.classified) break;
                if (remaining) libraryClassifyStatus.textContent = t('app.classifiedSome', { count: total, remaining });
            } while (remaining);
            libraryClassifyStatus.textContent = remaining
                ? t('app.classifiedPart', { count: total })
                : total ? t('app.classified', { count: total }) : t('app.nothingToClassify');
        } catch (error) {
            if (!controller.signal.aborted) libraryClassifyStatus.textContent = t('app.classifyFailed', { error: bookErrorMessage(error) });
        } finally {
            if (libraryClassification === controller) {
                libraryClassification = null;
                libraryClassify.disabled = false;
                if (platform.ownerKey() === owner) await loadLibrary({ quiet: true });
            }
        }
    });

    async function renderLibrary(books) {
        const render = ++libraryRender;
        // A PDF's text-layer PDF and EPUB are options on that PDF's card, not cards of their own.
        books = sortLibrary(books.filter(book => !book.editionOf));
        const covers = await Promise.all(books.map(book => book.coverUrl ? platform.assetUrl(book.coverUrl) : null));
        if (render !== libraryRender) return;
        if (wiki?.visible()) wiki.setBooks(books, covers);
        const resume = latestReadingBook(books);
        libraryResume.replaceChildren(...(resume ? resumeCard(resume, covers[books.indexOf(resume)]) : []));
        libraryToRead.hidden = false;
        libraryShelfToggle.hidden = !platform.createShelf;
        libraryControls.hidden = libraryCount.hidden = !books.length;
        libraryClassify.hidden = !platform.classifyLibrary || !books.some(book => canClassifyLibraryBook(book, platform.ownerKey()));
        libraryGrid.dataset.sort = currentSettings.librarySort || 'recent';
        updateLibraryView();
        const cards = new Map(books.map((book, index) => [book.id, libraryCard(book, covers[index], LIBRARY_BOOK_TYPES.includes(book.libraryType) ? t('library.types.' + book.libraryType) : '')]));
        libraryGrid.replaceChildren(...(currentSettings.libraryView === 'series' ? seriesCards(books, cards) : cards.values()));
        filterLibrary();
    }

    // --- Library order: last read, last added, by name, or the reader's own (dragged) order (reader-library-cards.js) ---
    const { sortLibrary, accountOrder, libraryCard, seriesCards, resumeCard } = createLibraryCards({
        platform, grid: libraryGrid, sortSelect: librarySort,
        settings: () => currentSettings, storeSettings, rerender: () => renderLibrary(globalLibrary), notify: libraryNotify,
        openBook, deleteBook, resetProgress, loadLibrary,
        openBookEdit: (book, coverUrl) => openBookEdit(book, coverUrl),
        isPdfBook: book => isPdfBook(book),
        textLayerControls: book => textLayerControls(book)
    });

    // --- A book's name and cover, from the "…" on its card (reader-book-edit.js) ---
    const openBookEdit = createBookEditor({ byId, platform, shelves: () => libraryShelves, onSaved: () => loadLibrary() });

    // --- Text of a PDF: text-less PDF -> text-layer PDF -> EPUB, from the PDF's card (reader-text-menu.js) ---
    const { isPdfBook, textLayerControls, rememberEdition } = createTextMenu({
        platform, library: () => globalLibrary, openBook, showLoading, hideLoading
    });

    async function deleteBook(book) {
        if (!book || !confirm(t('app.deleteConfirm', { title: book.title }))) return false;
        showLoading(t('app.deleting'));
        try {
            await platform.removeBook(book);
            // The server removes a PDF's text-layer PDF and EPUB with it.
            globalLibrary = globalLibrary.filter(item => item.id !== book.id && item.editionOf !== book.id);
            return true;
        } catch (error) {
            alert(t('app.deleteFailed', { error: bookErrorMessage(error) }));
            return false;
        } finally {
            hideLoading();
        }
    }

    async function resetProgress(book) {
        if (!await askConfirm({
            title: t('app.progressResetAsk'), text: t('app.progressResetText', { title: book.title }),
            action: t('app.progressReset'), danger: true
        })) return;
        try {
            // A place that was still to be saved would bring the old one back.
            if (pendingProgress?.id === book.id) pendingProgress = null;
            await progressWrite;
            const { position } = await platform.resetProgress(book.id);
            rememberStored(book.id, position);
            positionBases.set(book.id, position.positionRevision);
            await loadLibrary({ quiet: true });
            libraryNotify(t('app.progressResetDone', { title: book.title }));
        } catch (error) {
            libraryNotify(t('app.progressResetFailed', { error: bookErrorMessage(error) }));
        }
        libraryGrid.querySelector(`[data-book-id="${CSS.escape(book.id)}"] .book-open`)?.focus({ preventScroll: true });
    }

    deleteBookBtn.addEventListener('click', async () => {
        const book = bookRecord(currentBookId);
        if (await deleteBook(book)) closeReader();
    });

    const uploadQueue = createUploadQueue({
        getOwnerKey: () => platform.ownerKey(),
        run: platform.uploadBook,
        label: key => t('uploads.' + key),
        onComplete: async (_, { ownerKey }) => {
            if (platform.ownerKey() === ownerKey) await loadLibrary({ quiet: true });
        }
    });
    byId('reader-upload-btn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
        const files = [...fileInput.files];
        fileInput.value = '';
        const owner = platform.ownerKey();
        if (files.length && owner) uploadQueue.add(files, owner);
    });

    // --- Opening and closing books ---
    function releaseBook() {
        chat?.close();
        wiki?.close();
        calls?.close();
        libraryNotes.close();
        disposeObjectView?.();
        disposeObjectView = null;
        navBar.show(false);
        speechPanel.setOpen(false);
        linkHistory.clear();
        bookmarkPicker.stop();
        closeBookmarkModal();
        readerNotes.reset();
        clearTimeout(noteFlashTimer);
        syncNotice.hide();
        setReaderHighlight(document, 'reader-bookmark', null);
        setReaderHighlight(document, 'reader-bookmark-flash', null);
        setReaderHighlight(document, 'reader-note-flash', null);
        bookSearch.reset();
        flushProgress();
        clearTimeout(scrollSaveTimeout);
        clearTimeout(layoutTimer);
        clearTimeout(settleTimer);
        clearTimeout(pagedAlignTimer);
        session++;
        sessionAbort.abort();
        paginationAbort.abort();
        if (opening !== null) {
            opening = null;
            hideLoading();
        }
        sessionAbort = new AbortController();
        stopTTS();
        speechBlockViewer = null;
        closePageJumpModal();
        disposePdfPages();
        pdfText.release();
        showTextlessPdf(false);
        pdfLayoutView.reset();
        originalPdfSetting.hidden = true;
        openOriginalPdf.removeAttribute('href');
        pdfReadingAnchor = null;
        currentPdfDoc = null;
        currentPdfOutline = null;
        currentBookId = null;
        currentBookType = null;
        epubSpine = [];
        bookResources = null;
        htmlResourceUrl = null;
        if (visibleAssetFrame) cancelAnimationFrame(visibleAssetFrame);
        visibleAssetFrame = null;
        htmlSource = '';
        bookContent.replaceChildren();
        bookContent.classList.remove('pdf-content');
        currentChapterIndex = localPagedIndex = 0;
        currentGlobalPage = currentPdfPage = 1;
        totalBookPages = totalPdfPages = 0;
        paginationFailed = false;
        pagedIndicator.style.display = '';
        setNavigatingPage(false);
        scrollWindowBusy = false;
        layoutKey = '';
        epubPagination = createEpubPagination();
        layoutPosition = settledPosition = speechSection = speechResume = keptAnchor = null;
        scrollWindowAgain = speechRedirected = speechInView = false;
    }

    function showLibrary(page = '/') {
        readerView.style.display = 'none';
        libraryView.classList.add('active');
        libraryView.classList.toggle('notes-mode', page === '/notes');
        libraryView.classList.toggle('calls-mode', page === '/calls');
        libraryView.style.display = 'block';
        for (const link of libraryTabs.querySelectorAll('a')) {
            if (link.pathname === page) link.setAttribute('aria-current', 'page');
            else link.removeAttribute('aria-current');
        }
    }

    function closeReader() {
        releaseBook();
        showLibrary();
        closeSidebar(settingsSidebar);
        closeSidebar(tocSidebar);
        document.title = APP_TITLE;
        if (location.pathname !== '/') history.pushState(null, '', '/');
        window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
        return loadLibrary();
    }

    function commitPageMap(counts) {
        let offset = 1;
        epubSpine.forEach((chapter, index) => {
            chapter.pageCount = counts[index];
            chapter.missing = counts[index] === 0;
            chapter.startPage = offset;
            offset += counts[index];
        });
        totalBookPages = offset - 1;
    }

    function readCachedLayout(id, key, fileName) {
        try {
            const cache = JSON.parse(localStorage.getItem(PAGE_CACHE_PREFIX + id));
            if (cache?.key === key && cache.file === fileName && cache.layoutPlans?.length === epubSpine.length) {
                return cache;
            }
        } catch {}
        return null;
    }

    function updatePagedView() {
        if (!currentBookId) return;
        if (currentBookType === 'pdf') {
            currentGlobalPage = currentPdfPage;
            bookContent.querySelectorAll('.pdf-page').forEach(page => {
                page.classList.toggle('active-pdf-page', Number(page.dataset.pageIndex) === currentPdfPage);
            });
            pdfLayoutView.apply();
            pdfText.pageChanged();
        } else if (currentSettings.readingMode === 'paged') {
            bookViewport.style.setProperty('--rendered-pages', '1');
            const count = Math.max(1, Math.round(bookViewport.scrollWidth / bookViewport.clientWidth));
            bookViewport.style.setProperty('--rendered-pages', String(count));
            localPagedIndex = Math.max(0, Math.min(localPagedIndex, count - 1));
            bookViewport.scrollTo({ left: localPagedIndex * bookViewport.clientWidth, behavior: 'instant' });
        }
        updatePagedIndicator();
        loadVisibleAssets();
    }

    function updatePagedIndicator() {
        updateCurrentToc();
        const ready = totalBookPages > 0;
        if (ready && currentBookType === 'epub') {
            currentGlobalPage = epubSpine[currentChapterIndex].startPage + localPagedIndex;
        } else if (currentBookType === 'html') {
            currentGlobalPage = localPagedIndex + 1;
        }
        const missing = epubSpine.filter(chapter => chapter.missing).length;
        const warning = missing ? t('app.missingChapters', { count: missing }) : '';
        pagedIndicator.title = paginationFailed ? t('app.countFailed') : warning || t('reader.pageJumpTitle');
        // A failed count stays on screen in scroll mode too, where the indicator is otherwise hidden.
        pagedIndicator.style.display = paginationFailed ? 'block' : '';
        pagedPageText.textContent = isNavigatingPage && currentBookType === 'pdf' ? t('app.pdfPreparing')
            : ready ? t(missing ? 'app.pageOfIncomplete' : 'app.pageOf', { page: currentGlobalPage, total: totalBookPages })
                : t(paginationFailed ? 'app.countFailedShort' : 'app.counting');
        progressBar.style.width = ready ? (100 * currentGlobalPage / totalBookPages) + '%' : '0%';
        pageJumpInput.disabled = pageJumpSlider.disabled = pageJumpSubmit.disabled = !ready || isNavigatingPage;
        jumpTotalPages.textContent = ready ? totalBookPages : '…';
        pageJumpInput.max = pageJumpSlider.max = Math.max(1, totalBookPages);
        pagedPrevBtn.disabled = isNavigatingPage || (currentChapterIndex === 0 && localPagedIndex === 0 && currentPdfPage === 1);
        pagedNextBtn.disabled = isNavigatingPage || (ready && currentGlobalPage >= totalBookPages);
        if (currentBookType === 'pdf') pdfLayoutView.updatePage(currentPdfPage, totalPdfPages);
        if (pageJumpModal.open) pageJumpStatus.textContent = paginationFailed ? t('app.countFailed') : warning;
    }

    function updateLocation() {
        if (!currentBookId || !totalBookPages) return;
        chat?.pageChanged(currentGlobalPage);
        const params = new URLSearchParams();
        params.set('page', currentGlobalPage);
        if (currentBookType === 'epub') {
            params.set('ch', currentChapterIndex);
            params.set('local', localPagedIndex);
        }
        history.replaceState(null, '', '/book/' + currentBookId + '?' + params);
    }

    // The text anchor is measured when the position is written (capturePendingTextAnchor).
    // The locator is the screen-independent place other devices compare (reader-position.js).
    function captureProgress() {
        if (!currentBookId || !totalBookPages) return null;
        const count = currentBookType === 'epub' ? epubSpine[currentChapterIndex].pageCount : totalBookPages;
        const sectionIndex = currentBookType === 'pdf' ? currentPdfPage - 1 : currentChapterIndex;
        const section = bookContent.querySelector(':scope > section[data-index="' + sectionIndex + '"]');
        const scrollRatio = currentSettings.readingMode === 'scroll' && section
            ? sectionScrollRatio(section, 80, 1)
            : localPagedIndex / Math.max(1, count);
        return {
            id: currentBookId,
            data: {
                progress: 100 * currentGlobalPage / totalBookPages,
                chapterIndex: currentChapterIndex,
                pageIndex: currentGlobalPage,
                readerPosition: {
                    chapterIndex: currentChapterIndex, localPage: localPagedIndex,
                    globalPage: currentGlobalPage, scrollRatio, layoutKey,
                    readingMode: currentSettings.readingMode, anchor: null,
                    locator: { section: sectionIndex, char: null, ratio: scrollRatio }
                }
            }
        };
    }

    const linkHistory = createReaderLinkHistory({
        toast: byId('link-return-toast'),
        settingsButton: byId('link-return-settings'),
        settingsGroup: byId('link-return-setting'),
        capture: captureLinkPosition,
        restore: position => explicitly(() => restoreLinkPosition(position)),
        onReturn: () => closeSidebar(settingsSidebar)
    });

    function captureLinkPosition() {
        if (!currentBookId || isNavigatingPage) return null;
        const paged = currentSettings.readingMode === 'paged';
        const index = currentBookType === 'pdf' ? currentPdfPage - 1 : currentChapterIndex;
        const section = paged ? bookContent.querySelector(':scope > section[data-index="' + index + '"]')
            : [...bookContent.children].find(element => element.getBoundingClientRect().bottom > 100);
        if (!section) return null;
        const sectionIndex = Number(section.dataset.index);
        const count = chapterCountOf(sectionIndex);
        const ratio = paged ? localPagedIndex / count : sectionScrollRatio(section);
        const localPage = currentBookType === 'pdf' ? sectionIndex : paged ? localPagedIndex : Math.floor(ratio * count);
        const root = activeTextRoot(section);
        const kept = keptPositionAnchor(section, root, sectionIndex, paged);
        let anchor = kept;
        if (!anchor) {
            const captured = captureReaderTextAnchor(root, bookViewport, paged);
            if (captured) {
                const flow = flowAnchorFrom(section, root, captured.char, paged);
                anchor = { ...captured, char: flow.char };
            }
        }
        return {
            bookId: currentBookId,
            chapterIndex: currentBookType === 'epub' ? sectionIndex : 0,
            localPage,
            scrollRatio: ratio,
            layoutKey,
            readingMode: currentSettings.readingMode,
            globalPage: currentBookType === 'epub' ? (epubSpine[sectionIndex].startPage || 1) + localPage : localPage + 1,
            anchor
        };
    }

    // A restored or bookmarked place stays the position while it is on screen: a resize, a
    // reflow or Edge Read Aloud's bar must not move it to the first visible line. Columns
    // keep it until the page turns.
    function keptPositionAnchor(section, root, sectionIndex, paged) {
        if (!keptAnchor || keptAnchor.sectionIndex !== sectionIndex) return null;
        if (paged && currentBookType !== 'pdf') return keptAnchor.anchor;
        const mapped = activeAnchor(section, keptAnchor.anchor);
        const range = readerTextRange(root, mapped.char, 1);
        if (!range) return null;
        const rect = range.getBoundingClientRect();
        const bounds = readerViewBounds(paged);
        if (!(rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom)) return null;
        if (isOriginalPdfLayout()) {
            const originalViewport = range.startContainer.parentElement?.closest?.('.pdf-original-viewport');
            if (originalViewport) {
                const viewRect = originalViewport.getBoundingClientRect();
                if (!(rect.bottom > viewRect.top && rect.top < viewRect.bottom)) return null;
            }
        }
        // A bookmark stays at the reading line; other text keeps its height on screen.
        return keptAnchor.pin ? keptAnchor.anchor : { ...keptAnchor.anchor, paged, top: rect.top - (paged ? bounds.top : 80) };
    }

    async function prepareRestoreSection(position, { followSpeech, paged }) {
        // Edge's default start is not the reading position while it is being redirected.
        const following = followSpeech && !speechRedirected;
        // Keep the section either speech player reads; changing modes must not
        // detach its text or restart its utterance.
        const spokenSection = followSpeech && paged && currentBookType !== 'pdf'
            ? readerTts?.section() || (following ? speechHighlight(bookContent)?.closest('#book-content > section') : null)
            : null;
        const chapterIndex = spokenSection ? Number(spokenSection.dataset.index) : position.chapterIndex;
        const count = currentBookType === 'epub' ? epubSpine[chapterIndex].pageCount : totalBookPages;
        const index = currentBookType === 'pdf' ? position.localPage : chapterIndex;
        let section = bookContent.querySelector(':scope > section[data-index="' + index + '"]');
        // Reflow mounted text in place: speech tools such as Edge Read Aloud hold
        // its nodes and stop, losing their place, when it is rendered again.
        const mounted = currentBookType !== 'pdf' && section && section.dataset.loaded !== 'false';
        if (mounted) {
            if (paged) {
                // Paged mode shows one chapter: drop the scroll window's other sections.
                Array.from(bookContent.children).filter(element => element !== section).forEach(element => element.remove());
                currentChapterIndex = chapterIndex;
                window.scrollTo({ top: 0, behavior: 'instant' });
            }
        } else {
            const local = currentBookType === 'pdf' || (position.layoutKey === layoutKey && position.readingMode === currentSettings.readingMode)
                ? position.localPage : Math.min(count - 1, Math.floor(position.scrollRatio * count));
            await showLocation(position.chapterIndex, local, position.scrollRatio);
            section = bookContent.querySelector(':scope > section[data-index="' + index + '"]');
        }
        await pdfPageStates.get(section)?.hydration;
        if (isOriginalPdfLayout()) await pdfPageStates.get(section)?.viewer?.ready;
        if (!section?.isConnected || position.bookId !== currentBookId) return null;
        await settleSectionContent(section, epubPagination, getLayoutKey());
        return { section, index, count, mounted, following };
    }

    function alignRestoredSection(state, position, { followSpeech, paged }) {
        const { section, index, count, mounted, following } = state;
        const columned = paged && currentBookType !== 'pdf';
        const spoken = columned && followSpeech && readerTts?.section() === section
            ? viewportColumn(readerTts.range(), bookViewport)
            : following && columned ? speechHighlightColumn(section, bookViewport) : null;
        let page = spoken;
        if (page === null) {
            if (isOriginalPdfLayout()) {
                const root = activeTextRoot(section);
                const mapped = activeAnchor(section, position.anchor);
                const range = root && mapped ? readerTextRange(root, mapped.char, 1) : null;
                if (range) {
                    revealOriginalPdfRange(range);
                    const bounds = readerViewBounds(paged);
                    if (!rangeWithin(range, bounds)) {
                        (paged ? bookViewport : window).scrollBy({
                            top: range.getBoundingClientRect().top - (paged ? bounds.top : 80),
                            behavior: 'instant'
                        });
                    }
                }
            } else {
                page = restoreReaderTextAnchor(sectionTextRoot(section), bookViewport, paged, columned, position.anchor);
            }
        }
        // Edge's word only picks the page; later captures measure the page itself.
        if (spoken === null && !position.spoken && position.anchor && (page !== null || !columned)) {
            keptAnchor = { sectionIndex: index, anchor: position.anchor, pin: !!position.pin };
        }
        if (page !== null) {
            localPagedIndex = page;
            updatePagedView();
        } else if (mounted && paged) {
            updatePagedView();
        } else if (!paged && currentBookType !== 'pdf') {
            localPagedIndex = Math.floor(sectionScrollRatio(section) * count);
            updatePagedIndicator();
        }
        pdfReadingAnchor = capturePdfReadingAnchor();
        bookContent.focus({ preventScroll: true });
    }

    async function restoreLinkPosition(position, { followSpeech = false } = {}) {
        if (position.bookId !== currentBookId) return false;
        return navigate(async () => {
            const paged = currentSettings.readingMode === 'paged';
            const state = await prepareRestoreSection(position, { followSpeech, paged });
            if (state) alignRestoredSection(state, position, { followSpeech, paged });
        }, { followSpeech });
    }

    function capturePendingTextAnchor() {
        if (pendingProgress?.id !== currentBookId || pendingProgress.exact) return;
        const position = captureLinkPosition();
        const pending = pendingProgress.data.readerPosition;
        if (position && pending.chapterIndex === position.chapterIndex && pending.localPage === position.localPage) {
            pending.anchor = position.anchor;
            pending.locator = { ...pending.locator, char: position.anchor?.char ?? null };
        }
    }

    // --- Reading position across devices (reader-position.js) ---
    // Per book: the stored position revision this device's view continues (null when the
    // book was opened elsewhere, e.g. an old tab's link, until the reader moves on), and
    // the stored position last seen.
    const positionBases = new Map();
    const storedPositions = new Map();
    let explicitNavigation = 0;
    let restoring = 0;
    // The session whose book is being opened.
    let opening = null;
    let announcedConflict = null;

    // Contents, page jumps, links, the bookmark: the reader chose the place, which may lie
    // behind another device's position. Page turns, scrolling and speech only read on.
    async function explicitly(action) {
        explicitNavigation++;
        try { return await action(); } finally { explicitNavigation--; }
    }
    // Opening a book, or following another device, shows a stored place: nothing to save.
    async function withoutSaving(action) {
        restoring++;
        try { return await action(); } finally { restoring--; }
    }

    function rememberStored(id, stored) {
        storedPositions.set(id, stored);
        const book = bookRecord(id);
        if (book) {
            Object.assign(book, {
                readerPosition: stored.readerPosition, progress: stored.progress, pageIndex: stored.pageIndex,
                positionRevision: stored.positionRevision, positionUpdatedAt: stored.positionUpdatedAt,
                positionDevice: stored.positionDevice, bookmark: stored.bookmark
            });
        }
    }

    function flushProgress() {
        capturePendingTextAnchor();
        const owner = platform.ownerKey();
        if (!pendingProgress || !owner) return;
        const { id, data, intent } = pendingProgress;
        pendingProgress = null;
        progressWrite = progressWrite.then(async () => {
            // Earlier writes have landed: the revision this one builds on is known now.
            const base = positionBases.has(id) ? positionBases.get(id) : null;
            const sync = { base, intent, device: deviceInfo };
            const stored = storedPositions.get(id);
            if (stored) {
                // Nothing changed at all: no new revision. A new layout still renumbers the
                // page and the percentage of the same place.
                if (base !== null && base === stored.positionRevision && data.pageIndex === stored.pageIndex &&
                    data.progress === stored.progress &&
                    compareLocators(data.readerPosition.locator, stored.readerPosition?.locator) === 0) return;
                // A view opened elsewhere cannot move the account's position back (the server checks too).
                if (!progressVerdict(stored, data, sync).accept) {
                    announceConflict(id, stored);
                    return;
                }
            }
            const book = bookRecord(id);
            if (book) Object.assign(book, data);
            const result = await platform.saveProgress(id, data, owner, sync);
            if (!Number.isSafeInteger(result?.revision)) return;
            positionBases.set(id, result.revision);
            rememberStored(id, {
                ...storedPosition({ ...stored, ...data }),
                positionRevision: result.revision,
                positionUpdatedAt: result.updatedAt ?? Date.now(),
                positionDevice: deviceInfo,
                bookmark: stored?.bookmark ?? book?.bookmark ?? null
            });
            if (announcedConflict !== null && id === currentBookId) syncNotice.hide();
            announcedConflict = null;
        }).catch(error => {
            if (error?.code === 'position-conflict' && error.position) {
                announceConflict(id, error.position);
                return;
            }
            console.warn('Okuma konumu kaydedilemedi:', error);
            // A phone that lost its network keeps the place and tries again, unless it moved on.
            const transient = error instanceof TypeError || ['unavailable', 'deadline-exceeded', 'aborted', 'internal'].includes(error?.code);
            if (transient && !pendingProgress && platform.ownerKey() === owner) {
                pendingProgress = { id, data, intent, exact: true };
                clearTimeout(scrollSaveTimeout);
                scrollSaveTimeout = setTimeout(flushProgress, 10000);
            }
        });
    }

    function saveCurrentProgress() {
        updateLocation();
        // The opening restore and a followed device show a stored place: nothing to save.
        if (!restoring && opening !== session) {
            const previous = pendingProgress;
            pendingProgress = captureProgress();
            if (!layoutPosition && currentSettings.readingMode === 'paged' && currentBookType !== 'pdf') lastShownPosition = captureLinkPosition();
            if (pendingProgress) {
                pendingProgress.intent = explicitNavigation > 0 ||
                    (previous?.id === pendingProgress.id && previous.intent === 'navigate') ? 'navigate' : 'read';
            }
            clearTimeout(scrollSaveTimeout);
            scrollSaveTimeout = setTimeout(flushProgress, platform.progressDelay);
        }
        // Until the new position settles, a resize measures the current text instead.
        settledPosition = null;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(rememberSettledPosition, 150);
        speechInView = speechOnPage();
    }

    // The place shown now, comparable with stored positions.
    function currentLocator() {
        const position = captureLinkPosition();
        if (!position) return null;
        return {
            section: currentBookType === 'pdf' ? position.localPage : position.chapterIndex,
            char: position.anchor?.char ?? null,
            ratio: position.scrollRatio
        };
    }

    // "Tablet · Chrome · Android, 5 dk önce · %45" (PDFs name their page).
    function describeStored(stored) {
        const who = describeDeviceWho(stored.positionDevice, device.id, t('device.another'));
        const place = currentBookType === 'pdf'
            ? t('common.page', { page: stored.readerPosition?.globalPage || stored.pageIndex || 1 })
            : t('common.percent', { value: Math.max(0, Math.min(100, Math.round(Number(stored.progress) || 0))) });
        return [who, timeAgo(stored.positionUpdatedAt)].filter(Boolean).join(', ') + ' · ' + place;
    }

    async function goToStored(stored) {
        if (!currentBookId || !stored?.readerPosition) return;
        const id = currentBookId;
        positionBases.set(id, stored.positionRevision);
        syncNotice.hide();
        const bookmark = bookRecord(id)?.bookmark;
        const pin = !!bookmark && compareLocators(bookmark.locator, stored.readerPosition.locator) === 0;
        await withoutSaving(() => restoreLinkPosition({ ...stored.readerPosition, bookId: id, pin }));
        if (pin) flashBookmark();
    }

    // Another device's position was rejected here: offer it, or keep reading here.
    function announceConflict(id, stored) {
        rememberStored(id, stored);
        if (id !== currentBookId || announcedConflict === stored.positionRevision) return;
        announcedConflict = stored.positionRevision;
        syncNotice.show(t('app.conflict', { place: describeStored(stored) }), [
            { label: t('app.goThere'), action: () => goToStored(stored) },
            {
                label: t('app.stayHere'),
                action: () => {
                    positionBases.set(id, stored.positionRevision);
                    announcedConflict = null;
                    void explicitly(() => saveCurrentProgress());
                    flushProgress();
                }
            }
        ], 15000);
    }

    // Back on this tab: another device may have read on meanwhile. Continue from there,
    // with a way back, unless this view already moved on unsaved.
    async function refreshFromAccount() {
        const owner = platform.ownerKey();
        if (!owner || document.visibilityState === 'hidden') return;
        if (!currentBookId) {
            if (libraryView.style.display !== 'none' && globalLibrary.length) await loadLibrary({ quiet: true });
            return;
        }
        const id = currentBookId;
        const token = session;
        await progressWrite;
        const fresh = await loadFreshBook(id);
        // Never move text either speech player (or Edge Read Aloud) is reading.
        if (!fresh || token !== session || pendingProgress || isNavigatingPage || layoutPosition ||
            bookmarkPicker.active || readerTts?.active || speechHighlight(bookContent)) return;
        const known = storedPositions.get(id);
        const stored = storedPosition(fresh);
        rememberStored(id, stored);
        if (known && stored.positionRevision <= known.positionRevision) return;
        if (!stored.readerPosition || compareLocators(currentLocator(), stored.readerPosition.locator) === 0) {
            positionBases.set(id, stored.positionRevision);
            return;
        }
        const previous = captureLinkPosition();
        await goToStored(stored);
        if (token !== session) return;
        syncNotice.show(t('app.movedToLast', { place: describeStored(stored) }),
            previous ? [{ label: t('common.undo'), action: () => explicitly(() => restoreLinkPosition(previous)) }] : []);
    }

    async function loadFreshBook(id) {
        if (!platform.loadBook) return null;
        try {
            return await Promise.race([platform.loadBook(id), new Promise(resolve => setTimeout(resolve, 5000, null))]);
        } catch (error) {
            console.warn('Kitabın güncel konumu okunamadı:', error);
            return null;
        }
    }

    function speechOnPage() {
        if (currentBookType === 'pdf' || currentSettings.readingMode !== 'paged' || speechRedirected) return false;
        const column = speechHighlightColumn(bookContent, bookViewport);
        return column !== null && column === Math.round(bookViewport.scrollLeft / Math.max(1, bookViewport.clientWidth));
    }

    // Closing Edge's bar removes its highlight and then resizes the page. While the
    // page shows Edge's word, that word (not the page start) is the text to keep.
    function spokenLinkPosition(base) {
        if (!speechInView || !base) return null;
        const highlight = speechHighlight(bookContent);
        const word = highlight ? null : speechPositionWord(speechResume);
        const node = highlight ? document.createTreeWalker(highlight, NodeFilter.SHOW_TEXT).nextNode() : word?.startContainer;
        const section = node?.parentElement.closest('#book-content > section');
        if (!section || Number(section.dataset.index) !== base.chapterIndex) return null;
        const anchor = readerTextAnchorAt(section, node, word ? word.startOffset : 0, true);
        return anchor && { ...base, anchor, spoken: true };
    }

    // A resize event already reports the new geometry, so the text read before it
    // must be measured while the previous layout was still on screen.
    function rememberSettledPosition() {
        if (currentBookType === 'pdf' || layoutPosition || getLayoutKey() !== layoutKey) return;
        settledPosition = captureLinkPosition();
    }

    async function countBookPages() {
        paginationAbort.abort();
        paginationAbort = new AbortController();
        const signal = paginationAbort.signal;
        const token = session;
        if (bookResources) await bookResources.layoutReady;
        signal.throwIfAborted();
        layoutKey = getLayoutKey();
        const key = layoutKey;
        paginationFailed = false;
        totalBookPages = currentBookType === 'pdf' ? totalPdfPages : 0;
        updatePagedIndicator();
        if (!currentBookId || currentBookType === 'pdf') return;
        const book = bookRecord(currentBookId);
        const cacheKey = PAGE_CACHE_PREFIX + currentBookId;
        if (currentBookType === 'epub') {
            const cache = readCachedLayout(currentBookId, key, book.fileName);
            if (cache?.counts?.length === epubSpine.length &&
                cache.counts.every(n => Number.isSafeInteger(n) && n >= 0) &&
                epubPagination.restore(key, cache.layoutPlans)) {
                commitPageMap(cache.counts);
                updatePagedIndicator();
                return;
            }
        }
        const length = currentBookType === 'epub' ? epubSpine.length : 1;
        const counts = await measureOffscreenPages({
            bookContent, length, epubPagination, layoutKey: key, signal,
            loadSection: (index, doc, abortSignal) => currentBookType === 'epub'
                ? loadEpubChapter(index, doc, abortSignal) : makeHtmlSection(doc),
            isMissingChapter: (index, error) => currentBookType === 'epub' && error.status === 404 && error.url === epubSpine[index].url,
            onChapterMeasured: (index, total) => {
                pagedPageText.textContent = t('app.countingProgress', { done: index + 1, total });
            }
        });
        if (token !== session || key !== getLayoutKey()) return;
        if (currentBookType === 'epub') {
            commitPageMap(counts);
            try {
                localStorage.setItem(cacheKey, JSON.stringify({
                    key, file: book.fileName, counts, layoutPlans: epubPagination.serialize(key, length)
                }));
            } catch (_) {}
        } else {
            totalBookPages = counts[0];
        }
        updatePagedIndicator();
    }

    function startPagination() {
        const token = session;
        const work = countBookPages();
        // countBookPages replaced the abort controller synchronously: this is its own.
        const signal = paginationAbort.signal;
        paginationPromise = work.catch(error => {
            if (signal.aborted || token !== session || error.name === 'AbortError') return;
            console.error(error);
            paginationFailed = true;
            updatePagedIndicator();
        });
        return paginationPromise;
    }

    async function showLocation(chapterIndex, localPage = 0, scrollRatio = null, isCurrent = null) {
        const token = session;
        const location = ++locationVersion;
        const type = currentBookType;
        let section;
        if (type === 'epub') section = await loadEpubChapter(chapterIndex);
        else if (type === 'pdf') section = await pdfText.createSection(localPage + 1);
        else section = await makeHtmlSection(document);
        if (token !== session || location !== locationVersion || (isCurrent && !isCurrent())) return;
        disposePdfPages();
        bookContent.replaceChildren(section);
        currentChapterIndex = chapterIndex;
        currentPdfPage = type === 'pdf' ? localPage + 1 : 1;
        if (type === 'pdf') {
            mountPdfPage(section);
            if (isOriginalPdfLayout() && currentSettings.readingMode === 'scroll') {
                await pdfPageStates.get(section)?.viewer?.sizeReady;
                if (token !== session || location !== locationVersion || (isCurrent && !isCurrent())) return;
            }
        }
        bookViewport.scrollTo({ left: 0, top: 0, behavior: 'instant' });
        await settleSectionContent(bookContent, epubPagination, getLayoutKey());
        if (token !== session || location !== locationVersion) return;
        localPagedIndex = localPage;
        if (currentSettings.readingMode === 'paged') {
            window.scrollTo({ top: 0, behavior: 'instant' });
            updatePagedView();
        } else {
            const count = type === 'epub' ? epubSpine[chapterIndex].pageCount : totalBookPages;
            const ratio = type === 'pdf' ? 0 : scrollRatio === null ? localPage / Math.max(1, count) : scrollRatio;
            window.scrollTo({ top: Math.max(0, section.getBoundingClientRect().top + window.scrollY + ratio * section.offsetHeight - 80), behavior: 'instant' });
            updatePagedIndicator();
        }
        if (type === 'pdf') pdfReadingAnchor = capturePdfReadingAnchor();
        loadVisibleAssets();
    }

    async function navigate(action, { followSpeech = false } = {}) {
        if (!currentBookId || isNavigatingPage) return false;
        const token = session;
        if (!followSpeech) {
            readerTts?.navigation();
            ttsPosition = null;
            ttsInView = false;
        }
        setNavigatingPage(true);
        keptAnchor = null;
        updatePagedIndicator();
        try {
            await action();
            if (token === session) {
                saveCurrentProgress();
                navBar.hideUnlessHovered();
                return true;
            }
        } catch (error) {
            if (token === session && error.name !== 'AbortError') {
                console.error(error);
                pageJumpStatus.textContent = t('app.pageFailed', { error: error.message });
                if (!pageJumpModal.open) pageJumpModal.showModal();
            }
        } finally {
            if (token === session) {
                setNavigatingPage(false);
                updatePagedIndicator();
                readerTts?.layoutChanged();
                if (currentSettings.readingMode === 'scroll' && currentBookType === 'pdf' && isOriginalPdfLayout()) {
                    void updateScrollWindow();
                }
            }
        }
        return false;
    }

    async function goToPage(page) {
        if (pdfLayoutView.isDragging || !Number.isSafeInteger(page) || page < 1 || page > totalBookPages) return;
        return navigate(async () => {
            if (currentBookType === 'epub') {
                const index = epubSpine.findIndex(ch => page < ch.startPage + ch.pageCount);
                const local = page - epubSpine[index].startPage;
                if (currentChapterIndex === index && currentSettings.readingMode === 'paged') {
                    localPagedIndex = local;
                    updatePagedView();
                } else await showLocation(index, local);
            } else if (currentBookType === 'html' && currentSettings.readingMode === 'paged') {
                localPagedIndex = page - 1;
                updatePagedView();
            } else {
                await showLocation(0, page - 1);
            }
        });
    }

    async function turnPage(direction) {
        if (currentSettings.readingMode !== 'paged') return;
        if (totalBookPages) return goToPage(currentGlobalPage + direction);
        // Reading remains available while the full index is built.
        await navigate(async () => {
            const count = Math.max(1, Math.round(bookViewport.scrollWidth / bookViewport.clientWidth));
            if (localPagedIndex + direction >= 0 && localPagedIndex + direction < count) {
                localPagedIndex += direction;
                updatePagedView();
            } else if (currentBookType === 'epub') {
                const index = currentChapterIndex + direction;
                if (index >= 0 && index < epubSpine.length) await showLocation(index, direction < 0 ? Number.MAX_SAFE_INTEGER : 0);
            }
        });
    }
    const goToNextPage = () => turnPage(1);
    const goToPrevPage = () => turnPage(-1);

    async function hydrateScrollSection(index, active, token = session, location = locationVersion, isCurrent = null) {
        let section = bookContent.querySelector(':scope > section[data-index="' + index + '"]');
        if (section?.dataset.loaded === 'true') return section;
        const isEpub = currentBookType === 'epub';
        const fresh = isEpub ? await loadEpubChapter(index) : await pdfText.createSection(index + 1);
        if (token !== session || location !== locationVersion || currentSettings.readingMode !== 'scroll' || (isCurrent && !isCurrent())) return null;
        const top = active.getBoundingClientRect().top;
        if (section) {
            disposePdfPage(section);
            section.replaceWith(fresh);
        } else {
            const after = [...bookContent.children].find(element => Number(element.dataset.index) > index);
            bookContent.insertBefore(fresh, after || null);
        }
        section = fresh;
        if (!isEpub) {
            mountPdfPage(section);
            if (isOriginalPdfLayout() && currentSettings.readingMode === 'scroll') {
                await pdfPageStates.get(section)?.viewer?.sizeReady;
                if (token !== session || location !== locationVersion || currentSettings.readingMode !== 'scroll' || (isCurrent && !isCurrent())) return null;
            }
        }
        if (active.isConnected) window.scrollBy({ top: active.getBoundingClientRect().top - top, behavior: 'instant' });
        await settleSectionContent(section, epubPagination, getLayoutKey());
        return token === session && location === locationVersion ? section : null;
    }

    function pruneDistantSections(start, end, speaking) {
        for (const element of bookContent.children) {
            const elementIndex = Number(element.dataset.index);
            if ((elementIndex >= start && elementIndex <= end) || speaking.includes(elementIndex) || element.dataset.loaded !== 'true') continue;
            const height = element.getBoundingClientRect().height;
            disposePdfPage(element);
            element.replaceChildren();
            element.style.height = height + 'px';
            element.dataset.loaded = 'false';
        }
    }

    // Keep only the visible scroll chapter and its neighbours hydrated. Empty
    // placeholders preserve scroll offsets and are rehydrated when revisited.
    async function updateScrollWindow() {
        // A request made while busy (a scroll or Edge entering another section) runs afterwards.
        if (scrollWindowBusy) {
            scrollWindowAgain = true;
            return;
        }
        if (isNavigatingPage || pdfLayoutView.isDragging || currentSettings.readingMode !== 'scroll' || !['epub', 'pdf'].includes(currentBookType)) return;
        scrollWindowBusy = true;
        const token = session;
        const location = locationVersion;
        const isEpub = currentBookType === 'epub';
        try {
            const sections = Array.from(bookContent.children);
            const active = sections.find(el => el.getBoundingClientRect().bottom > 100) || sections.at(-1);
            if (!active) return;
            const index = Number(active.dataset.index);
            if (isEpub) currentChapterIndex = index;
            else currentPdfPage = currentGlobalPage = index + 1;
            const length = isEpub ? epubSpine.length : totalPdfPages;
            const start = Math.max(0, index - 1);
            let end = Math.min(length - 1, index + 1);
            // Both players keep the spoken section and the following section
            // mounted even when the reader scrolls away.
            const spoken = [speechHighlight(bookContent)?.closest('#book-content > section'), readerTts?.section()].filter(Boolean);
            const speaking = spoken.flatMap(section => [Number(section.dataset.index), Number(section.dataset.index) + 1]).filter(i => i < length);
            const hydrate = i => hydrateScrollSection(i, active, token, location);
            for (let i = start; i <= end; i++) {
                const section = await hydrate(i);
                if (!section) return;
                // Short sections at the viewport end need a following chapter to leave room to scroll.
                if (i === end && end < length - 1 && section.getBoundingClientRect().bottom < innerHeight + 200) end++;
            }
            for (const i of speaking) {
                if ((i < start || i > end) && !await hydrate(i)) return;
            }
            pruneDistantSections(start, end, speaking);
            const current = bookContent.querySelector(':scope > section[data-index="' + index + '"]');
            localPagedIndex = isEpub ? Math.floor(sectionScrollRatio(current) * (epubSpine[index].pageCount || 1)) : index;
            updatePagedIndicator();
            saveCurrentProgress();
            loadVisibleAssets();
        } catch (error) {
            if (error.name !== 'AbortError') console.error(error);
        } finally {
            if (token === session) {
                scrollWindowBusy = false;
                if (scrollWindowAgain) {
                    scrollWindowAgain = false;
                    void updateScrollWindow();
                }
            }
        }
    }

    function syncScrollPage() {
        if (currentBookType === 'epub' || currentBookType === 'pdf') updateScrollWindow();
        else if (currentBookType === 'html') {
            const max = document.documentElement.scrollHeight - innerHeight;
            localPagedIndex = Math.max(0, Math.min(totalBookPages - 1, Math.floor((window.scrollY / Math.max(1, max)) * totalBookPages)));
            updatePagedIndicator();
            saveCurrentProgress();
        }
    }

    function openPageJumpModal() {
        if (!currentBookId) return;
        updatePagedIndicator();
        pageJumpInput.value = pageJumpSlider.value = currentGlobalPage;
        pageJumpStatus.textContent = paginationFailed ? t('app.countFailed') : totalBookPages
            ? (epubSpine.some(ch => ch.missing) ? pagedIndicator.title : '') : t('app.numbering');
        if (!pageJumpModal.open) pageJumpModal.showModal();
        pageJumpInput.focus();
        pageJumpInput.select();
    }
    function closePageJumpModal() { if (pageJumpModal.open) pageJumpModal.close(); }

    function scheduleRepagination() {
        if (currentBookType === 'pdf') {
            const anchor = pdfReadingAnchor;
            pdfLayoutView.apply();
            restorePdfReadingAnchor(anchor);
            restoreTtsTextAnchor();
            readerTts?.layoutChanged();
            return;
        }
        // Until the initial page map exists, openBook owns layout changes. A concurrent
        // reflow would abort that count and replace a requested page with the cover.
        if (opening === session && !totalBookPages) return;
        // A pending reflow must also follow a resize back to the counted layout.
        if (!currentBookId || (getLayoutKey() === layoutKey && !layoutPosition)) return;
        clearTimeout(settleTimer);
        const settled = settledPosition?.bookId === currentBookId &&
            settledPosition.readingMode === currentSettings.readingMode ? settledPosition : null;
        const shown = lastShownPosition?.bookId === currentBookId && currentSettings.readingMode === 'paged' &&
            lastShownPosition.readingMode === 'paged' ? lastShownPosition : null;
        const base = settled || shown || captureLinkPosition();
        layoutPosition ||= ttsLinkPosition(base) || spokenLinkPosition(base) || base;
        paginationAbort.abort();
        totalBookPages = 0;
        paginationFailed = false;
        updatePagedIndicator();
        clearTimeout(layoutTimer);
        layoutTimer = setTimeout(reflowBook, 180, session, ++layoutGeneration);
    }

    // Reflow the mounted text first; the page map is then counted off-screen and
    // only renumbers the position, so the visible text is never rendered again.
    async function reflowBook(token, generation) {
        try {
            if (token !== session) return;
            if (isNavigatingPage) {
                layoutTimer = setTimeout(reflowBook, 180, token, generation);
                return;
            }
            const position = layoutPosition;
            if (position && currentBookId) await restoreLinkPosition(position, { followSpeech: true });
            if (position && currentBookId && position.readingMode === 'paged') lastShownPosition = position;
            // A later geometry change keeps the remembered text and reflows again.
            if (token !== session || generation !== layoutGeneration) return;
            layoutPosition = null;
            readerTts?.layoutChanged();
            await startPagination();
            if (token !== session || generation !== layoutGeneration || !totalBookPages) return;
            if (currentSettings.readingMode === 'scroll') syncScrollPage();
            else {
                updatePagedIndicator();
                saveCurrentProgress();
            }
        } catch (error) { if (error.name !== 'AbortError') console.error(error); }
    }

    async function loadBookSource(book, token, signal) {
        const fileName = (book.fileName || '').toLowerCase();
        if (fileName.endsWith('.pdf')) {
            currentBookType = 'pdf';
            // The session signal closes the PDF.js loading task when the book closes.
            const [{ document: pdf }, { textless }, originalUrl] = await Promise.all([
                platform.openPdf(book, {
                    signal,
                    onError: error => { if (token === session) pagedIndicator.title = bookErrorMessage(error); }
                }),
                pdfText.open(book),
                platform.assetUrl(book.bookUrl)
            ]);
            if (token !== session) return;
            currentPdfDoc = pdf;
            totalBookPages = totalPdfPages = pdf.numPages;
            showTextlessPdf(textless);
            originalPdfSetting.hidden = false;
            openOriginalPdf.href = originalUrl;
            return;
        }
        if (/\.(epub|htmlz|zip)$/.test(fileName)) {
            currentBookType = fileName.endsWith('.epub') ? 'epub' : 'html';
            const resources = await platform.openResources(book, signal);
            if (token !== session) return;
            bookResources = resources;
            if (currentBookType === 'epub') {
                epubSpine = await loadEpubSpineFromResources(fetchText);
            } else {
                const main = (await resources.names()).find(name => /\.html?$/i.test(name));
                if (!main) throw new Error(t('app.noHtml'));
                htmlResourceUrl = new URL(main.split('/').map(encodeURIComponent).join('/'), RESOURCE_BASE).href;
                htmlSource = await resources.text(htmlResourceUrl);
            }
            return;
        }
        currentBookType = 'html';
        htmlSource = await platform.fetchHtml(book, signal);
    }

    /** The contents list of the open PDF. A long one asks for many parts of the file, so no page waits for it. */
    async function showPdfOutline(book, token, signal) {
        let outline = [];
        try { outline = await loadPdfOutline(currentPdfDoc, signal); }
        catch (error) {
            if (token !== session) return;
            console.warn('PDF içindekiler okunamadı:', error);
        }
        if (token !== session) return;
        currentPdfOutline = outline;
        renderToc(book);
    }

    function resolveInitialLocation(book, params) {
        // A citation is an explicit page request, even if a different device is further ahead.
        const isCitation = ['wiki', 'chat'].includes(params.get('from')) && (params.has('page') || params.has('ch'));
        const saved = isCitation ? null : book.readerPosition;
        let chapter = currentBookType === 'epub' ? Number(params.get('ch') ?? saved?.chapterIndex ?? book.chapterIndex ?? 0) : 0;
        chapter = Number.isSafeInteger(chapter) ? Math.max(0, Math.min(chapter, epubSpine.length - 1)) : 0;
        if (currentBookType !== 'epub') chapter = 0;
        let local = Math.max(0, Number(params.get('local') ?? saved?.localPage ?? 0) || 0);
        if (currentBookType === 'pdf') local = Math.max(0, Math.min(totalPdfPages - 1, (Number(params.get('page') ?? book.pageIndex) || 1) - 1));
        return { saved, chapter, local };
    }

    async function reconcileOpenedPosition(book, id, chapter, saved, params, token) {
        const paramsMatchSaved = !!saved &&
            (!params.has('ch') || Number(params.get('ch')) === saved.chapterIndex) &&
            (!params.has('local') || Number(params.get('local')) === saved.localPage) &&
            (!params.has('page') || Number(params.get('page')) === saved.globalPage);
        const savedTarget = saved?.anchor && totalBookPages > 0 && paramsMatchSaved;
        // The account's position is the bookmark: open at that very sentence.
        const atBookmark = !!savedTarget && !!book.bookmark && compareLocators(book.bookmark.locator, saved.locator) === 0;
        if (savedTarget) {
            await restoreLinkPosition({ ...saved, bookId: id, chapterIndex: chapter, pin: atBookmark });
        } else if (totalBookPages > 0 && params.has('page') && !params.has('ch')) {
            const target = Math.max(1, Math.min(totalBookPages, Number(params.get('page')) || 1));
            if (currentBookType !== 'pdf' || currentPdfPage !== target) await goToPage(target);
            else {
                updatePagedView();
                updateLocation();
            }
        } else {
            // A position saved under another layout keeps its place in the chapter, not its page number.
            // PDF pages never reflow.
            if (currentBookType !== 'pdf' && totalBookPages > 0 && saved && saved.layoutKey !== layoutKey && !params.has('local')) {
                const count = currentBookType === 'epub' ? epubSpine[chapter].pageCount : totalBookPages;
                await navigate(() => showLocation(chapter, Math.min(count - 1, Math.floor(saved.scrollRatio * count)), saved.scrollRatio));
            }
            updatePagedView();
        }
        if (currentSettings.readingMode === 'scroll') await updateScrollWindow();
        if (token !== session) return;
        if (['wiki', 'chat'].includes(params.get('from')) && params.get('find')) {
            await revealCitation(currentBookType === 'pdf' ? currentPdfPage - 1 : chapter, params.get('find'));
            if (token !== session) return;
        }
        const stored = storedPosition(book);
        storedPositions.set(id, stored);
        positionBases.set(id, stored.positionRevision);
        // A tab restored with its old page link while another device read further: the
        // account's newer position opens, with a way back to the tab's page.
        const urlTarget = ['page', 'ch', 'local'].some(name => params.has(name));
        const otherDevice = !!stored.positionDevice && stored.positionDevice.id !== device.id;
        if (urlTarget && !paramsMatchSaved && otherDevice && saved?.locator &&
            (compareLocators(currentLocator(), saved.locator) ?? 0) < 0) {
            const linked = captureLinkPosition();
            await goToStored(stored);
            if (token !== session) return;
            syncNotice.show(t('app.furtherElsewhere', { place: describeStored(stored) }),
                linked ? [{ label: t('app.backToTab'), action: () => explicitly(() => restoreLinkPosition(linked)) }] : [], 12000);
        }
        refreshBookmarkHighlight();
        if (atBookmark) flashBookmark();
        if (!document.activeElement || document.activeElement === document.body || !readerView.contains(document.activeElement)) {
            bookContent.focus({ preventScroll: true });
        }
    }

    /** `exact` opens the PDF itself; otherwise one whose text was made opens as its text-layer PDF, with the same pages. */
    async function openBook(id, { notePosition, exact = false } = {}) {
        const linked = location.pathname === '/book/' + id;
        const edition = !exact && globalLibrary.find(book => book.editionOf === id && book.editionKind === 'text-layer');
        if (edition) id = edition.id;
        releaseBook();
        disposeObjectView = installObjectView(bookContent);
        const token = session;
        const signal = sessionAbort.signal;
        showLoading(t('app.opening'));
        // Opening shows a stored or linked place; only the reader's own moves are saved.
        opening = token;
        try {
            // Another device may have read on since the library loaded: use the book's
            // latest record, after this device's own last write has landed. The book's file never
            // changes, so it is opened meanwhile.
            const known = bookRecord(id);
            const [fresh] = await Promise.all([
                Promise.race([progressWrite, new Promise(resolve => setTimeout(resolve, 3000))]).then(() => loadFreshBook(id)),
                known && loadBookSource(known, token, signal)
            ]);
            if (token !== session) return;
            const index = globalLibrary.findIndex(item => item.id === id);
            if (fresh) {
                if (index >= 0) globalLibrary[index] = { ...globalLibrary[index], ...fresh };
                else globalLibrary.push(fresh);
            }
            const book = bookRecord(id);
            if (!book) throw new Error(t('app.bookNotFound'));
            currentBookId = id;
            // Load the catalogue while opening the book. No book text is sent until Play.
            if (platform.speech) readerTts?.loadVoices();
            const params = new URLSearchParams(linked ? location.search : '');
            if (!linked) history.pushState(null, '', '/book/' + id);
            else if (edition) history.replaceState(null, '', '/book/' + id + location.search);
            currentBookTitle.textContent = document.title = book.title;
            if (!known) await loadBookSource(book, token, signal);
            if (token !== session) return;
            libraryView.classList.remove('active');
            libraryView.style.display = 'none';
            readerView.style.display = 'block';
            window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
            applySettings();
            // A saved page plan's key names the archive version the layout index reports, which may arrive after the
            // first chapter: on a reopen wait briefly for it, or the plan is not recognized and pages are measured again.
            if (currentBookType === 'epub' && bookResources.layoutReady && bookResources.sourceVersion === undefined &&
                localStorage.getItem(PAGE_CACHE_PREFIX + currentBookId)) {
                await Promise.race([bookResources.layoutReady.catch(() => {}), new Promise(resolve => setTimeout(resolve, 2000))]);
                if (token !== session) return;
            }
            const { saved, chapter, local } = resolveInitialLocation(book, params);
            setNavigatingPage(true);
            updatePagedIndicator();
            if (currentBookType === 'epub') {
                const cache = readCachedLayout(currentBookId, getLayoutKey(), book.fileName);
                if (cache) epubPagination.restore(cache.key, cache.layoutPlans);
            }
            await showLocation(chapter, local, saved?.readingMode === 'scroll' ? saved.scrollRatio : null);
            if (token !== session) return;
            setNavigatingPage(false);
            renderToc(book);
            if (currentBookType === 'pdf') void showPdfOutline(book, token, signal);
            hideLoading();
            // The first page may already be visible while its neighbours are loading. Honour a Play pressed
            // during that interval just as we do after a later page turn.
            readerTts?.layoutChanged();
            do {
                await startPagination();
                if (token !== session) return;
            } while (!paginationFailed && currentBookType !== 'pdf' && getLayoutKey() !== layoutKey);
            await reconcileOpenedPosition(book, id, chapter, saved, params, token);
            if (notePosition && token === session) await goToNote(notePosition);
            // A character's wiki page leads here to speak with them.
            if (params.get('talk') && token === session) void chat?.open(params.get('talk'));
        } catch (error) {
            if (token === session && error.name !== 'AbortError') {
                console.error(error);
                alert(t('app.openFailed', { error: bookErrorMessage(error) }));
                closeReader();
            }
        } finally {
            if (opening === token) opening = null;
            if (token === session) hideLoading();
        }
    }

    function updateCurrentToc() {
        return updateReaderToc(tocList, currentBookType === 'pdf'
            ? { pdfPage: currentPdfPage } : { sectionIndex: currentChapterIndex });
    }

    function renderToc(book) {
        tocList.replaceChildren();
        if (currentBookType === 'pdf') {
            renderPdfToc(currentPdfOutline || [], tocList, {
                bookId: currentBookId,
                onNavigate: async page => {
                    closeSidebar(tocSidebar);
                    await linkHistory.follow(() => explicitly(() => goToPage(page)), { fromContents: true });
                }
            });
            if (!tocList.children.length) {
                tocList.textContent = t(currentPdfOutline ? 'app.pdfNoToc' : 'app.tocLoading');
            }
            updateCurrentToc();
            return;
        }
        for (const item of book.toc || []) {
            const index = epubSpine.findIndex(chapter => chapter.id === item.link.replace(/^#/, ''));
            const li = document.createElement('li');
            const link = document.createElement('a');
            link.href = item.link;
            link.textContent = item.title;
            if (index >= 0) link.dataset.sectionIndex = index;
            link.addEventListener('click', async event => {
                event.preventDefault();
                if (index < 0) return;
                closeSidebar(tocSidebar);
                await linkHistory.follow(() => explicitly(() => navigate(() => showLocation(index))), { fromContents: true });
            });
            li.appendChild(link);
            tocList.appendChild(li);
        }
        if (!tocList.children.length) tocList.textContent = t('app.noToc');
        updateCurrentToc();
    }

    // --- Book sources ---
    async function fetchText(url, signal = sessionAbort.signal) {
        if (!bookResources) throw new Error(t('app.resourcesNotReady'));
        // The spine URL identifies a missing chapter while pages are counted.
        try { return await bookResources.text(url, signal); }
        catch (error) { error.url = url; throw error; }
    }

    async function buildEpubChapter(resources, chapter, index, targetDocument, signal) {
        if (!chapter) throw new Error(t('app.chapterNotFound'));
        const html = await resources.text(chapter.url, signal).catch(error => { error.url = chapter.url; throw error; });
        signal.throwIfAborted();
        const section = await resources.section(html, chapter.url, targetDocument, index, chapter.id);
        signal.throwIfAborted();
        section.dataset.readerStartPage = String(chapter.startPage || 1);
        section.dataset.readerLayoutType = chapter.layout;
        section.dataset.readerProgression = chapter.progression;
        return section;
    }

    function loadEpubChapter(index, targetDocument = document, signal = sessionAbort.signal) {
        return buildEpubChapter(bookResources, epubSpine[index], index, targetDocument, signal);
    }

    async function makeHtmlSection(targetDocument) {
        if (bookResources) return bookResources.section(htmlSource, htmlResourceUrl, targetDocument);
        // A standalone HTML file has no archive assets: keep the imported document inert,
        // with the same link and style rules as archive chapters.
        return makeStandaloneHtmlSection(htmlSource, targetDocument);
    }

    // --- PDF reading anchor & page lifecycle ---
    function capturePdfReadingAnchor() {
        if (currentBookType !== 'pdf') return null;
        const paged = currentSettings.readingMode === 'paged';
        const line = paged ? bookViewport.getBoundingClientRect().top + 20 : 100;
        const section = paged
            ? bookContent.querySelector('.pdf-page[data-page-index="' + currentPdfPage + '"]')
            : Array.from(bookContent.children).find(element => element.getBoundingClientRect().bottom > line);
        if (!section || section.dataset.loaded !== 'true') return null;
        if (isOriginalPdfLayout()) {
            const viewport = section.querySelector('.pdf-original-viewport');
            const maxScroll = viewport ? Math.max(0, viewport.scrollHeight - viewport.clientHeight) : 0;
            const scrollFraction = maxScroll > 0 ? Math.max(0, Math.min(1, viewport.scrollTop / maxScroll)) : 0;
            const rect = section.getBoundingClientRect();
            const point = Math.max(line, rect.top);
            return {
                section, node: section, index: -1, point,
                fraction: Math.max(0, Math.min(1, (point - rect.top) / Math.max(1, rect.height))),
                original: true, scrollFraction
            };
        }
        const blocks = Array.from(section.querySelector('.pdf-page-text')?.children || []);
        const node = blocks.find(element => element.getBoundingClientRect().bottom > line) || section;
        const rect = node.getBoundingClientRect();
        const point = Math.max(line, rect.top);
        return {
            section, node, index: blocks.indexOf(node), point,
            fraction: Math.max(0, Math.min(1, (point - rect.top) / Math.max(1, rect.height)))
        };
    }

    function pdfAnchorShift(anchor) {
        if (!anchor?.section.isConnected) return null;
        const node = anchor.original || isOriginalPdfLayout() ? anchor.section
            : anchor.node.isConnected ? anchor.node
                : anchor.section.querySelector('.pdf-page-text')?.children[anchor.index] || anchor.section;
        const rect = node.getBoundingClientRect();
        return rect.top + anchor.fraction * rect.height - anchor.point;
    }

    function restorePdfReadingAnchor(anchor) {
        const delta = pdfAnchorShift(anchor);
        if (delta === null) return;
        if (currentSettings.readingMode === 'paged') bookViewport.scrollBy({ top: delta, behavior: 'instant' });
        else window.scrollBy({ top: delta, behavior: 'instant' });
        if (anchor.original && isOriginalPdfLayout()) {
            const viewport = anchor.section.querySelector('.pdf-original-viewport');
            if (viewport) {
                const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
                viewport.scrollTop = anchor.scrollFraction * maxScroll;
                pdfPageStates.get(anchor.section)?.viewer?.schedule?.();
            }
        }
        pdfReadingAnchor = capturePdfReadingAnchor();
    }

    function mountPdfPage(section) {
        const state = { viewer: null };
        pdfPageStates.set(section, state);
        pdfLayoutView.apply();
        state.hydration = pdfText.mount(section, state);
        state.hydration?.then(() => {
            if (pdfPageStates.get(section) === state && Number(section.dataset.index) + 1 === currentPdfPage) chat?.pageChanged(currentPdfPage);
        }, () => {});
    }

    function disposePdfPage(section) {
        const state = pdfPageStates.get(section);
        if (!state) return;
        if (state.viewer && state.viewer === speechBlockViewer) speechBlockViewer = null;
        pdfText.dispose(section, state);
        pdfLayoutView.dispose(section, state);
        pdfPageStates.delete(section);
    }

    function disposePdfPages() {
        for (const section of pdfPageStates.keys()) disposePdfPage(section);
    }

    // Edge Read Aloud turns pages itself by aligning the spoken word with the
    // viewport edge (e.g. 980 instead of 900). When a horizontal scroll ends, snap
    // back to the page grid and adopt that page; the reader's own turns are aligned.
    function alignPagedScroll() {
        clearTimeout(pagedAlignTimer);
        if (!currentBookId || currentBookType === 'pdf' || currentSettings.readingMode !== 'paged' ||
            isNavigatingPage || layoutPosition) return;
        const width = bookViewport.clientWidth;
        if (!width) return;
        const page = Math.round(bookViewport.scrollLeft / width);
        if (Math.abs(bookViewport.scrollLeft - page * width) > 1) bookViewport.scrollTo({ left: page * width, behavior: 'instant' });
        if (page === localPagedIndex) return;
        localPagedIndex = page;
        keptAnchor = null;
        updatePagedIndicator();
        saveCurrentProgress();
        loadVisibleAssets();
    }

    // --- Edge Read Aloud integration ---
    // Ctrl+Shift+U, or Play after Edge paused itself (another tab became active),
    // starts Edge Read Aloud at its default point: the first loaded text, the page's
    // first <h1>, or reader chrome before the book.
    function isDefaultSpeechStart(highlight) {
        if (!bookContent.contains(highlight)) {
            return !!(highlight.compareDocumentPosition(bookContent) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        const heading = highlight.closest('h1');
        if (heading && heading === document.querySelector('h1')) return true;
        const first = Array.from(bookContent.children).find(section => section.dataset.loaded !== 'false');
        const rootSelector = isOriginalPdfLayout() ? '.pdf-source-text .textLayer' : '.pdf-page-text';
        return !!first?.contains(highlight) && speechStartsContainer(first, highlight,
            node => currentBookType !== 'pdf' || !!node.parentElement.closest(rootSelector));
    }

    function restoreSpeechView(view, paged) {
        if (currentBookType === 'pdf') {
            if (pdfAnchorShift(view.anchor) === null) return null;
            restorePdfReadingAnchor(view.anchor);
            const rootSelector = isOriginalPdfLayout() ? '.pdf-source-text .textLayer' : '.pdf-page-text';
            return {
                roots: Array.from(bookContent.querySelectorAll(paged
                    ? '.pdf-page[data-page-index="' + currentPdfPage + '"] ' + rootSelector : ':scope > section ' + rootSelector)),
                start: null
            };
        }
        if (paged) {
            const section = bookContent.querySelector(':scope > section[data-index="' + currentChapterIndex + '"]');
            if (!section) return null;
            // Leave the page indicator text alone: Edge may be reading it right now.
            const left = view.page * bookViewport.clientWidth;
            if (Math.abs(bookViewport.scrollLeft - left) > 1) bookViewport.scrollTo({ left, behavior: 'instant' });
            // Opening Edge's bar reflows the page, which may now begin before the text
            // the reader's page began with: start from that text.
            const start = keptAnchor?.sectionIndex === currentChapterIndex ? readerTextAnchorWord(section, keptAnchor.anchor) : null;
            return { roots: [section], start };
        }
        // A pending reflow remembers the reader's text; otherwise the scroll offset does.
        const pending = layoutPosition?.bookId === currentBookId && layoutPosition.readingMode === 'scroll' ? layoutPosition : null;
        const section = pending && bookContent.querySelector(':scope > section[data-index="' + pending.chapterIndex + '"]');
        if (section && section.dataset.loaded !== 'false' && readerTextAnchorShift(section, bookViewport, false, pending.anchor) !== null) {
            restoreReaderTextAnchor(section, bookViewport, false, false, pending.anchor);
        } else {
            window.scrollTo({ top: view.scrollY, behavior: 'instant' });
        }
        return {
            roots: Array.from(bookContent.children).filter(element => element.dataset.loaded !== 'false'),
            start: null
        };
    }

    function pickSpeechRedirectWord(highlight, resume, fresh, paged, { roots, start }) {
        const screen = readerViewBounds(paged);
        // Scroll mode reads from the reader's reading line, as its saved positions do; a
        // jump places its target there, so reading starts at the target, not above it.
        const reading = paged ? screen : readerViewBounds(false, 80);
        const spoken = document.createRange();
        spoken.selectNodeContents(highlight);
        const inBook = bookContent.contains(highlight);
        // A new start on the reader's page is the reader's own choice, e.g. "Read aloud" from a point.
        if (fresh && inBook && rangeWithin(spoken, reading)) return null;
        const last = fresh ? null : speechPositionWord(resume);
        if (last && wordOnScreen(last, screen)) return last;
        if (inBook && wordOnScreen(spoken, reading)) return null;
        return (start && wordOnScreen(start, reading) ? start : null) || firstVisibleWord(roots, reading);
    }

    // Bring a start back to the reader: restore the reader's own view (Edge has
    // already scrolled to its start), then select the word Edge read last when it is
    // on screen (Play), else the page's first word, unless Edge's start is itself on
    // screen. Edge moves to a selection made while it plays and clears it.
    // `view` is the reader's view just before Edge's scroll; during a navigation, or
    // the paged reflow for Edge's bar, the settled page decides it instead.
    function redirectSpeechStart(resume, view = null, attempt = 0, fresh = false) {
        const highlight = speechHighlight(document);
        const paged = currentSettings.readingMode === 'paged';
        const busy = isNavigatingPage || (paged && layoutPosition);
        if (currentBookId && highlight && busy && attempt < 15) {
            setTimeout(redirectSpeechStart, 200, resume, null, attempt + 1, fresh);
            return;
        }
        // Edge's own start remains the reading position unless a word is selected below.
        speechRedirected = false;
        if (!currentBookId || !highlight || busy) return;
        view ||= { scrollY: window.scrollY, page: localPagedIndex, anchor: pdfReadingAnchor };
        const target = restoreSpeechView(view, paged);
        if (!target) return;
        const word = pickSpeechRedirectWord(highlight, resume, fresh, paged, target);
        if (!word) return;
        selectForSpeech(word);
        speechRedirected = true;
    }

    watchSpeechHighlight(document, (highlight, fresh) => {
        if (!currentBookId) return;
        // Ctrl+Shift+U or Play starts anywhere Edge chooses; Play after Edge paused itself
        // jumps back to its default point over the spoken text.
        if (fresh || isDefaultSpeechStart(highlight) && (!bookContent.contains(highlight) || speechRestarted(speechResume, highlight))) {
            // Runs before the scroll event of Edge's own jump: the reader's view is still known.
            if (fresh || !speechRedirected) {
                speechRedirected = true;
                redirectSpeechStart(speechResume, { scrollY: lastScrollY, page: localPagedIndex, anchor: pdfReadingAnchor }, 0, fresh);
            }
        } else {
            speechRedirected = false;
            speechResume = speechPosition(highlight);
        }
        speechInView = speechOnPage();
        const section = highlight.closest('#book-content > section');
        if (section === speechSection) return;
        speechSection = section;
        // Mount the section after the one Edge now reads, even off screen.
        if (section && currentSettings.readingMode === 'scroll') void updateScrollWindow();
    });

    // --- Routing ---
    const PAGE_NAMES = { '/notes': 'notes.libraryTitle', '/wiki': 'nav.wiki', '/calls': 'calls.title' };
    function showPageName() {
        const name = PAGE_NAMES[location.pathname];
        if (name) document.title = t(name) + ' · ' + APP_TITLE;
    }
    async function handleRouting() {
        const owner = platform.ownerKey();
        if (!owner) return;
        if (location.pathname === '/' && new URLSearchParams(location.search).has('continue-reading')) {
            history.replaceState(null, '', '/');
            const library = closeReader();
            const token = session;
            await library;
            if (token !== session || platform.ownerKey() !== owner || location.pathname !== '/') return;
            const book = latestReadingBook(globalLibrary.filter(item => !item.editionOf));
            if (book) await openBook(book.id);
            return;
        }
        if (location.pathname === '/notes' && platform.listLibraryNotes) {
            releaseBook();
            showLibrary('/notes');
            showPageName();
            await libraryNotes.open();
            return;
        }
        if (location.pathname === '/wiki' && wiki) {
            releaseBook();
            showLibrary('/wiki');
            showPageName();
            wiki.open();
            await loadLibrary();
            return;
        }
        if (location.pathname === '/calls' && calls) {
            releaseBook();
            showLibrary('/calls');
            showPageName();
            calls.open();
            return;
        }
        const bookId = location.pathname.match(/^\/book\/(book_[A-Za-z0-9_-]+)$/)?.[1];
        if (!bookId) { closeReader(); return; }
        // A book added on another device is not in a library loaded earlier.
        if (!globalLibrary.some(book => book.id === bookId)) await loadLibrary();
        if (globalLibrary.some(book => book.id === bookId)) await openBook(bookId);
        else closeReader();
    }

    // --- App speech: the shared controller owns utterances, not reader DOM. ---
    const ttsToggle = byId('tts-toggle');
    const ttsPanel = byId('tts-player');
    const [ttsPrevious, ttsNext, ttsClose] = ['tts-prev-sentence', 'tts-next-sentence', 'tts-close'].map(byId);
    const ttsSpeedSelect = byId('tts-speed');
    const ttsVoiceSelect = byId('tts-voice');
    const ttsEngineSelect = byId('tts-engine');
    readerTts = createReaderTts({
        content: bookContent, speedSelect: ttsSpeedSelect, voiceSelect: ttsVoiceSelect, engineSelect: ttsEngineSelect,
        cloud: platform.speech ? createCloudSpeech({ stream: platform.speech.stream }) : null,
        cloudVoices: platform.speech?.voices,
        getRoots: ttsRoots, getStartWord: ttsStartWord,
        getContext: () => ({
            bookId: currentBookId,
            paged: currentSettings.readingMode === 'paged',
            columned: currentSettings.readingMode === 'paged' && currentBookType !== 'pdf',
            busy: isNavigatingPage || !!layoutPosition
        }),
        reveal: revealTtsWord, nextSection: nextTtsSection,
        markBlock: (block, previous) => {
            if (previous?.classList?.contains('reader-pdf-block')) {
                const prevSection = previous.closest('#book-content > section');
                const prevViewer = (prevSection && pdfPageStates.get(prevSection)?.viewer) || speechBlockViewer;
                prevViewer?.markSpeechBlock?.(null);
                if (prevViewer === speechBlockViewer) speechBlockViewer = null;
            } else {
                previous?.classList?.remove('tts-highlight');
            }
            if (speechBlockViewer && (!block || !block.classList?.contains('reader-pdf-block'))) {
                speechBlockViewer.markSpeechBlock?.(null);
                speechBlockViewer = null;
            }
            if (block?.classList?.contains('reader-pdf-block')) {
                const section = block.closest('#book-content > section');
                const viewer = section ? pdfPageStates.get(section)?.viewer : null;
                if (speechBlockViewer && speechBlockViewer !== viewer) speechBlockViewer.markSpeechBlock?.(null);
                viewer?.markSpeechBlock?.(block);
                speechBlockViewer = viewer || null;
            } else {
                block?.classList?.add('tts-highlight');
            }
        },
        // The next PDF page's text, out of the document, when it is not shown yet (paged mode).
        peekNext: (section, ahead) => currentBookType === 'pdf' && !isOriginalPdfLayout() && pdfText.pageText
            ? pdfText.pageText(Number(section.dataset.pageIndex) + ahead) : null,
        onPosition: word => {
            const section = word.startContainer.parentElement.closest('#book-content > section');
            if (!section) return;
            const previous = ttsPosition?.sectionIndex;
            const paged = currentSettings.readingMode === 'paged';
            const root = activeTextRoot(section);
            const raw = readerTextAnchorAt(root, word.startContainer, word.startOffset, paged);
            if (!raw) return;
            const anchor = flowAnchorFrom(section, root, raw.char, paged);
            const bounds = readerViewBounds(paged);
            anchor.top = word.getBoundingClientRect().top - (anchor.paged ? bounds.top : 80);
            ttsPosition = { sectionIndex: Number(section.dataset.index), anchor };
            ttsInView = rangeWithin(word, bounds);
            if (previous !== ttsPosition.sectionIndex && currentSettings.readingMode === 'scroll') void updateScrollWindow();
        },
        onState: ({ active, playing, buffering }) => {
            if (playing) chat?.hush();
            const state = !active ? 'idle' : playing ? 'playing' : 'paused';
            const [icon, label] = buffering ? ['fa-spinner fa-spin', 'app.speechBuffering'] : SPEECH_BUTTON[state];
            ttsToggle.dataset.state = state;
            ttsToggle.setAttribute('aria-busy', String(!!buffering));
            ttsToggle.querySelector('i').className = 'fa-solid ' + icon;
            live(ttsToggle, 'title', () => t(label));
            live(ttsToggle, 'aria-label', () => t(label));
            ttsPrevious.disabled = ttsNext.disabled = ttsClose.disabled = !active;
        }
    });

    function stopTTS() {
        readerTts?.stop();
        ttsPosition = null;
        ttsInView = false;
    }

    function ttsRoots() {
        const original = isOriginalPdfLayout();
        return [...bookContent.children]
            .filter(section => section.dataset.loaded !== 'false')
            .map(section => original ? sourceTextRoot(section) : sectionTextRoot(section))
            .filter(root => root && (original ? !!readerText(root).trim() : !root.querySelector('.pdf-empty-text')));
    }

    function ttsStartWord() {
        const paged = currentSettings.readingMode === 'paged';
        const roots = ttsRoots();
        const kept = paged && keptAnchor ? roots.find(root => Number(root.closest('#book-content > section')?.dataset.index) === keptAnchor.sectionIndex) : null;
        const keptSection = kept ? kept.closest('#book-content > section') : null;
        const word = kept && readerTextAnchorWord(kept, activeAnchor(keptSection, keptAnchor.anchor));
        const screen = readerViewBounds(paged);
        if (word && rangeWithin(word, screen) && (!isOriginalPdfLayout() || wordOnScreen(word, screen))) return word;
        const bounds = paged ? screen : readerViewBounds(false, 80);
        // A screen of blank rows only (a half title's page between its title and its device): the next word down.
        return firstVisibleWord(roots, bounds) || (paged ? null : nextWordBelow(roots, bounds));
    }

    function ttsLinkPosition(base) {
        if (!readerTts?.range() || !ttsInView || !ttsPosition || !base) return null;
        return {
            ...base,
            chapterIndex: currentBookType === 'epub' ? ttsPosition.sectionIndex : 0,
            anchor: ttsPosition.anchor,
            spoken: true
        };
    }

    function restoreTtsTextAnchor() {
        if (!readerTts?.range() || !ttsInView || !ttsPosition) return;
        const section = readerTts.section();
        const root = activeTextRoot(section);
        const anchor = activeAnchor(section, ttsPosition.anchor);
        if (isOriginalPdfLayout()) {
            const range = root && anchor ? readerTextRange(root, anchor.char, 1) : null;
            if (range) revealOriginalPdfRange(range);
            return;
        }
        restoreReaderTextAnchor(root, bookViewport, currentSettings.readingMode === 'paged', false, anchor);
    }

    function revealTtsWord(word) {
        if (isNavigatingPage || layoutPosition || !word.startContainer.isConnected) return;
        const section = word.startContainer.parentElement.closest('#book-content > section');
        const paged = currentSettings.readingMode === 'paged';
        if (paged && currentBookType !== 'pdf') {
            const chapter = Number(section.dataset.index);
            const page = viewportColumn(word, bookViewport);
            if (chapter !== currentChapterIndex || page !== localPagedIndex ||
                Math.abs(bookViewport.scrollLeft - page * bookViewport.clientWidth) > 1) {
                currentChapterIndex = chapter;
                localPagedIndex = page;
                keptAnchor = null;
                updatePagedView();
                saveCurrentProgress();
            }
        } else {
            if (currentBookType === 'pdf' && paged) {
                const page = Number(section.dataset.pageIndex);
                if (page !== currentPdfPage) {
                    currentPdfPage = page;
                    localPagedIndex = page - 1;
                    updatePagedView();
                    saveCurrentProgress();
                }
            }
            const originalViewport = word.startContainer.parentElement?.closest?.('.pdf-original-viewport');
            if (originalViewport) {
                revealOriginalPdfRange(word);
                const bounds = readerViewBounds(paged);
                if (!rangeWithin(word, bounds)) {
                    (paged ? bookViewport : window).scrollBy({ top: word.getBoundingClientRect().top - (paged ? bounds.top + 20 : 80), behavior: 'instant' });
                    if (paged) saveCurrentProgress();
                    else syncScrollPage();
                }
                const viewer = pdfPageStates.get(section)?.viewer;
                const block = word.startContainer.parentElement?.closest?.('.reader-pdf-block');
                if (block) viewer?.markSpeechBlock?.(block);
                viewer?.schedule?.();
            } else {
                const bounds = readerViewBounds(paged);
                const rect = word.getBoundingClientRect();
                if (!rangeWithin(word, bounds)) {
                    (paged ? bookViewport : window).scrollBy({ top: rect.top - (paged ? bounds.top + 20 : 80), behavior: 'instant' });
                    if (paged) saveCurrentProgress();
                    else syncScrollPage();
                }
            }
        }
        loadVisibleAssets();
    }

    async function nextTtsSection(section, direction, isCurrent) {
        const index = Number(section.dataset.index) + direction;
        const length = currentBookType === 'epub' ? epubSpine.length : currentBookType === 'pdf' ? totalPdfPages : 1;
        if (index < 0 || index >= length || !isCurrent()) return null;
        const token = session;
        const location = locationVersion;
        if (currentSettings.readingMode === 'paged') {
            const moved = await navigate(() => showLocation(currentBookType === 'epub' ? index : 0,
                currentBookType === 'pdf' ? index : direction < 0 ? Number.MAX_SAFE_INTEGER : 0, null, isCurrent), { followSpeech: true });
            if (!moved || token !== session || !isCurrent()) return null;
        } else {
            const active = [...bookContent.children].find(element => element.getBoundingClientRect().bottom > 100) || section;
            if (!await hydrateScrollSection(index, active, token, location, isCurrent)) return null;
        }
        const next = bookContent.querySelector(':scope > section[data-index="' + index + '"]');
        await pdfPageStates.get(next)?.hydration;
        if (isOriginalPdfLayout()) await pdfPageStates.get(next)?.viewer?.ready;
        return token === session && isCurrent() && next?.isConnected ? next : null;
    }

    function rememberTtsView() {
        const word = readerTts?.range();
        if (!word || layoutPosition) return;
        const paged = currentSettings.readingMode === 'paged';
        const bounds = readerViewBounds(paged);
        ttsInView = rangeWithin(word, bounds);
        if (ttsInView && ttsPosition) ttsPosition.anchor.top = word.getBoundingClientRect().top - (paged ? bounds.top : 80);
    }

    const speechPanel = createSpeechPanelController({
        toggle: ttsToggle,
        panel: ttsPanel,
        selects: [ttsSpeedSelect, ttsEngineSelect, ttsVoiceSelect],
        onOpen: () => readerTts?.loadVoices(),
        onActivate: () => {
            if (readerTts.active) { readerTts.togglePlayPause(); return; }
            if (isOriginalPdfLayout()) {
                const section = bookContent.querySelector(':scope > section[data-page-index="' + currentPdfPage + '"]')
                    || [...bookContent.children].find(el => el.dataset.loaded !== 'false');
                const viewer = pdfPageStates.get(section)?.viewer;
                if (viewer?.ready && !sourceTextRoot(section)?.textContent?.trim()) {
                    const token = session;
                    void viewer.ready.then(() => {
                        if (token === session && currentBookId && !readerTts.active) readerTts.start();
                    });
                    return;
                }
            }
            readerTts.start();
        }
    });

    // --- Ayraç: the sentence the reader chose to continue from (reader-bookmark.js) ---
    const bookmarkPicker = createBookmarkPicker({
        content: bookContent,
        bar: byId('bookmark-picker'),
        cancelButton: byId('bookmark-picker-cancel'),
        onPick: caret => { void placeBookmark(caret); },
        onCancel: () => bookContent.focus({ preventScroll: true })
    });

    function bookmarkFound() {
        const bookmark = currentBookId ? bookRecord(currentBookId)?.bookmark : null;
        if (!bookmark) return null;
        const section = bookContent.querySelector(':scope > section[data-index="' +
            (currentBookType === 'pdf' ? bookmark.localPage : bookmark.chapterIndex) + '"]');
        return findSavedQuote(section, bookmark);
    }

    function findSavedQuote(section, position) {
        if (!section || section.dataset.loaded === 'false') return null;
        const flowRoot = sectionTextRoot(section);
        const root = isOriginalPdfLayout() ? sourceTextRoot(section) : flowRoot;
        if (!root) return null;
        if (flowRoot && root !== flowRoot && position.anchor) {
            const start = activeAnchorFrom(section, position.anchor.char);
            const end = activeAnchorFrom(section, position.anchor.char + (position.length || 1));
            const mapped = {
                ...position,
                anchor: { ...position.anchor, char: start },
                length: end > start ? end - start : (position.length || 1)
            };
            return bookmarkRange(root, mapped);
        }
        return bookmarkRange(root, position);
    }

    let bookmarkFrame = null;
    function refreshBookmarkHighlight() {
        if (bookmarkFrame) return;
        bookmarkFrame = requestAnimationFrame(() => {
            bookmarkFrame = null;
            setReaderHighlight(document, 'reader-bookmark', bookmarkFound()?.range || null);
        });
    }

    let bookmarkFlashTimer = null;
    function flashBookmark() {
        requestAnimationFrame(() => {
            const found = bookmarkFound();
            if (!found) return;
            setReaderHighlight(document, 'reader-bookmark-flash', found.range, 1);
            clearTimeout(bookmarkFlashTimer);
            bookmarkFlashTimer = setTimeout(() => setReaderHighlight(document, 'reader-bookmark-flash', null), 2500);
        });
    }

    function sectionTitle(index) {
        let title = null;
        for (const link of tocList.querySelectorAll('a[data-section-index]')) {
            if (Number(link.dataset.sectionIndex) <= index) title = link.textContent.trim();
        }
        return title || (currentBookType === 'pdf' ? null : t('common.chapter', { number: index + 1 }));
    }

    function describeBookmark(bookmark) {
        const who = describeDeviceWho(bookmark.device, device.id);
        const place = currentBookType === 'pdf' ? t('common.page', { page: bookmark.localPage + 1 }) : sectionTitle(bookmark.chapterIndex);
        return [place, [who, timeAgo(bookmark.createdAt)].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
    }

    function renderBookmarkModal() {
        const bookmark = bookRecord(currentBookId)?.bookmark;
        bookmarkCurrent.hidden = !bookmark;
        if (bookmark) {
            const excerpt = bookmark.excerpt.replace(/\s+/g, ' ').trim();
            byId('bookmark-excerpt').textContent = '“' + excerpt + (bookmark.length > bookmark.excerpt.length ? '…' : '') + '”';
            byId('bookmark-meta').textContent = describeBookmark(bookmark);
        }
        const stored = storedPositions.get(currentBookId);
        const known = !!stored?.readerPosition && stored.positionRevision > 0;
        byId('bookmark-saved-meta').textContent = known ? describeStored(stored) : t('app.noStoredPosition');
        bookmarkSavedGo.hidden = !known || compareLocators(currentLocator(), stored.readerPosition.locator) === 0;
    }

    function openBookmarkModal() {
        if (!currentBookId) return;
        navBar.show(false);
        renderBookmarkModal();
        if (!bookmarkModal.open) bookmarkModal.showModal();
        byId('bookmark-place').focus();
    }
    function closeBookmarkModal() {
        if (bookmarkModal.open) bookmarkModal.close();
    }

    function resolveBookmarkSentence(caret, paged) {
        let node = caret?.node;
        let offset = caret?.offset ?? 0;
        if (!caret) {
            const word = firstVisibleWord(ttsRoots(), readerViewBounds(paged, 80));
            if (!word) return null;
            node = word.startContainer;
            offset = word.startOffset;
        }
        const section = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('#book-content > section');
        const root = section && section.dataset.loaded !== 'false' ? activeTextRoot(section) : null;
        const sentence = root?.contains(node) ? sentenceAt(root, node, offset) : null;
        const start = sentence && readerTextAnchorAt(root, sentence.range.startContainer, sentence.range.startOffset, paged);
        if (!start) {
            syncNotice.show(t('app.tapSentence'), [], 4000);
            return null;
        }
        return { section, root, sentence, start };
    }

    function buildQuotePosition({ section, root, sentence, start }, paged) {
        const end = readerTextAnchorAt(root, sentence.range.endContainer, sentence.range.endOffset, paged);
        const index = Number(section.dataset.index);
        const pdf = currentBookType === 'pdf';
        const count = chapterCountOf(index);
        let localPage = index;
        let ratio = 0;
        if (!pdf && paged) {
            localPage = viewportColumn(sentence.range, bookViewport) ?? localPagedIndex;
            ratio = localPage / count;
        } else if (!pdf) {
            ratio = sectionScrollRatio(section, sentence.range.getBoundingClientRect().top);
            localPage = Math.min(count - 1, Math.floor(ratio * count));
        }
        const flowRoot = sectionTextRoot(section);
        const rawEndChar = end?.char ?? start.char + sentence.text.length;
        const flowStart = flowAnchorFrom(section, root, start.char, paged);
        let length = Math.max(1, rawEndChar - start.char);
        let excerptText = sentence.text;
        if (pdf && flowRoot && root !== flowRoot && readerText(flowRoot).trim()) {
            const flowEndChar = flowAnchorFrom(section, root, rawEndChar, paged).char;
            if (flowEndChar > flowStart.char) {
                length = flowEndChar - flowStart.char;
                const flowRange = readerTextRange(flowRoot, flowStart.char, length);
                const text = flowRange?.toString().trim();
                if (text) excerptText = text;
            }
        }
        const anchor = { char: flowStart.char, top: 0, paged };
        const chapterIndex = currentBookType === 'epub' ? index : 0;
        const globalPage = currentBookType === 'epub' ? (epubSpine[index].startPage || 1) + localPage : localPage + 1;
        const locator = { section: index, char: flowStart.char, ratio };
        const position = {
            chapterIndex, localPage, globalPage, scrollRatio: ratio, layoutKey,
            readingMode: currentSettings.readingMode, anchor,
            length,
            excerpt: excerptOf(excerptText),
            textSource: pdf ? section.dataset.textSource || null : null,
            locator, createdAt: Date.now(), device: deviceInfo
        };
        return { index, chapterIndex, localPage, globalPage, ratio, anchor, locator, position };
    }

    // The bookmark is the reading position too: exactly this sentence, on every device.
    async function placeBookmark(caret) {
        if (!currentBookId || isNavigatingPage) return;
        const paged = currentSettings.readingMode === 'paged';
        const resolved = resolveBookmarkSentence(caret, paged);
        if (!resolved) return;
        bookmarkPicker.stop();
        const id = currentBookId;
        const { index, chapterIndex, localPage, globalPage, ratio, anchor, locator, position: bookmark } = buildQuotePosition(resolved, paged);
        const book = bookRecord(id);
        if (book) book.bookmark = bookmark;
        const stored = storedPositions.get(id);
        if (stored) stored.bookmark = bookmark;
        keptAnchor = { sectionIndex: index, anchor, pin: true };
        refreshBookmarkHighlight();
        flashBookmark();
        clearTimeout(scrollSaveTimeout);
        pendingProgress = {
            id, intent: 'navigate', exact: true,
            data: {
                progress: totalBookPages ? 100 * globalPage / totalBookPages : Number(book?.progress) || 0,
                chapterIndex, pageIndex: globalPage,
                readerPosition: {
                    chapterIndex, localPage, globalPage, scrollRatio: ratio, layoutKey,
                    readingMode: currentSettings.readingMode, anchor, locator
                }
            }
        };
        flushProgress();
        const owner = platform.ownerKey();
        progressWrite = progressWrite.then(() => platform.saveBookmark?.(id, bookmark, owner)).then(() => {
            if (id === currentBookId) syncNotice.show(t('app.bookmarkPlaced'), [], 5000);
        }).catch(error => {
            console.warn('Ayraç kaydedilemedi:', error);
            if (id === currentBookId) syncNotice.show(t('app.bookmarkFailed', { error: bookErrorMessage(error) }), [], 8000);
        });
    }

    async function goToBookmark() {
        const bookmark = bookRecord(currentBookId)?.bookmark;
        if (!bookmark) return;
        closeBookmarkModal();
        const id = currentBookId;
        if (await linkHistory.follow(() => explicitly(() => restoreLinkPosition({ ...bookmark, bookId: id, pin: true }))) !== false) flashBookmark();
    }

    function captureNote(range) {
        const paged = currentSettings.readingMode === 'paged';
        const node = range.startContainer;
        const section = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('#book-content > section');
        const root = section && section.dataset.loaded !== 'false' ? activeTextRoot(section) : null;
        if (!root?.contains(node) || !root.contains(range.endContainer)) return null;
        const text = range.toString().trim();
        if (!text || text.length > 4000) return null;
        const start = readerTextAnchorAt(root, node, range.startOffset, paged);
        if (!start) return null;
        const { position } = buildQuotePosition({ section, root, sentence: { range, text }, start }, paged);
        return { quote: text, position };
    }

    let noteFlashTimer;
    async function goToNote(position) {
        if (!currentBookId) return;
        const target = { ...position, bookId: currentBookId };
        await linkHistory.follow(() => explicitly(() => navigate(async () => {
            const paged = currentSettings.readingMode === 'paged';
            const state = await prepareRestoreSection(target, { followSpeech: false, paged });
            if (!state) return;
            const found = findSavedQuote(state.section, target);
            const probe = foldQuery(target.excerpt).slice(0, 48);
            const matched = found && probe && foldQuery(found.range.toString()).startsWith(probe);
            if (matched) {
                const root = activeTextRoot(state.section);
                target.anchor = flowAnchorFrom(state.section, root, found.char, paged);
                target.anchor.top = 0;
            }
            alignRestoredSection(state, target, { followSpeech: false, paged });
            setReaderHighlight(document, 'reader-note-flash', matched ? found.range : null, 1);
            clearTimeout(noteFlashTimer);
            if (matched) noteFlashTimer = setTimeout(() => setReaderHighlight(document, 'reader-note-flash', null), 3000);
            else syncNotice.show(t('app.quoteNotFound'), [], 4500);
        })));
    }

    function removeBookmark() {
        const id = currentBookId;
        const book = bookRecord(id);
        if (!book?.bookmark || !confirm(t('app.bookmarkRemoveConfirm'))) return;
        book.bookmark = null;
        const stored = storedPositions.get(id);
        if (stored) stored.bookmark = null;
        if (keptAnchor?.pin) keptAnchor = { ...keptAnchor, pin: false };
        refreshBookmarkHighlight();
        renderBookmarkModal();
        const owner = platform.ownerKey();
        progressWrite = progressWrite.then(() => platform.saveBookmark?.(id, null, owner))
            .catch(error => console.warn('Ayraç kaldırılamadı:', error));
    }

    // --- Kitapta ara: the contents panel searches every section's text (reader-search.js) ---
    // EPUB chapters are built in a document of their own, the way they are shown (the same text nodes); PDF
    // pages are read as PDF.js text items, without laying out every page; the shown page decides the match.
    let searchDocument = null;
    async function searchSectionText(index, signal) {
        if (currentBookType === 'pdf') {
            const page = await currentPdfDoc.getPage(index + 1);
            signal.throwIfAborted();
            return pdfSearchText((await page.getTextContent()).items);
        }
        searchDocument ||= document.implementation.createHTMLDocument('');
        try {
            return readerText(currentBookType === 'epub' ? await loadEpubChapter(index, searchDocument, signal) : await makeHtmlSection(searchDocument));
        } catch (error) {
            // A chapter missing from the archive has nothing to find (its page count is 0 too).
            if (error.status === 404) return '';
            throw error;
        }
    }

    function searchLabel(index) {
        if (currentBookType !== 'pdf') return currentBookType === 'epub' ? sectionTitle(index) : '';
        let title = null;
        for (const link of tocList.querySelectorAll('a[data-pdf-page]')) {
            if (Number(link.dataset.pdfPage) <= index + 1) title = link.textContent.trim();
        }
        return t('common.page', { page: index + 1 }) + (title ? ' · ' + title : '');
    }

    function searchRoots() {
        const original = isOriginalPdfLayout();
        return [...bookContent.children]
            .filter(section => section.dataset.loaded !== 'false')
            .map(section => ({ index: Number(section.dataset.index), root: original ? sourceTextRoot(section) : sectionTextRoot(section) }))
            .filter(entry => entry.root);
    }

    async function revealTextMatch(section, root, index, match) {
        const pdf = currentBookType === 'pdf';
        const paged = currentSettings.readingMode === 'paged';
        const range = readerTextRange(root, match.start, match.end - match.start);
        if (!range) return null;
        revealReaderObjectTarget(range.startContainer);
        if (paged && !pdf) {
            currentChapterIndex = index;
            localPagedIndex = viewportColumn(range, bookViewport) ?? localPagedIndex;
            updatePagedView();
        } else {
            const originalViewport = range.startContainer.parentElement?.closest?.('.pdf-original-viewport');
            if (originalViewport) {
                revealOriginalPdfRange(range, { line: 1 / 3 });
                const bounds = readerViewBounds(paged);
                const rect = range.getBoundingClientRect();
                if (!rangeWithin(range, bounds)) {
                    const line = bounds.top + Math.max(paged ? 20 : 80, (bounds.bottom - bounds.top) / 3);
                    (paged ? bookViewport : window).scrollBy({ top: rect.top - line, behavior: 'instant' });
                }
            } else {
                const bounds = readerViewBounds(paged);
                const line = bounds.top + Math.max(paged ? 20 : 80, (bounds.bottom - bounds.top) / 3);
                (paged ? bookViewport : window).scrollBy({ top: range.getBoundingClientRect().top - line, behavior: 'instant' });
            }
            if (!paged) {
                // The scroll window follows after the navigation; the saved place is the hit's section now.
                if (pdf) {
                    currentPdfPage = currentGlobalPage = index + 1;
                    localPagedIndex = index;
                } else currentChapterIndex = index;
                updatePagedIndicator();
            }
        }
        const bounds = readerViewBounds(paged);
        const flowAnchor = flowAnchorFrom(section, root, match.start, paged);
        flowAnchor.top = range.getBoundingClientRect().top - (paged ? bounds.top : 80);
        keptAnchor = { sectionIndex: index, anchor: flowAnchor };
        return match.occurrence ?? 0;
    }

    async function revealCitation(sectionIndex, quote) {
        if (!quote) return;
        const section = bookContent.querySelector(':scope > section[data-index="' + sectionIndex + '"]');
        if (!section?.isConnected) return;
        await pdfPageStates.get(section)?.hydration;
        if (isOriginalPdfLayout()) await pdfPageStates.get(section)?.viewer?.ready;
        await settleSectionContent(section, epubPagination, getLayoutKey());
        if (!section.isConnected) return;
        const root = activeTextRoot(section);
        if (!root) return;
        const folded = foldQuery(String(quote).replace(/\s+/g, ' ').trim().slice(0, 64));
        if (!folded) return;
        const matches = searchText(readerText(root), folded);
        if (matches.length) await revealTextMatch(section, root, sectionIndex, matches[0]);
    }

    // Show a hit's section (in place when it is shown already) and put its match a third down the screen; a
    // reflow keeps it there. Returns the match's occurrence in the shown text.
    async function showSearchHit(hit) {
        const pdf = currentBookType === 'pdf';
        const paged = currentSettings.readingMode === 'paged';
        const index = hit.section;
        const selector = ':scope > section[data-index="' + index + '"]';
        let section = bookContent.querySelector(selector);
        const shown = section && section.dataset.loaded !== 'false' &&
            (!paged || (pdf ? currentPdfPage === index + 1 : currentChapterIndex === index));
        if (!shown) {
            await showLocation(pdf ? 0 : index, pdf ? index : 0, 0);
            section = bookContent.querySelector(selector);
        }
        if (!section?.isConnected) return null;
        await pdfPageStates.get(section)?.hydration;
        if (isOriginalPdfLayout()) await pdfPageStates.get(section)?.viewer?.ready;
        await settleSectionContent(section, epubPagination, getLayoutKey());
        if (!section.isConnected) return null;
        const root = activeTextRoot(section);
        const match = root && bookSearch.locate(root, hit);
        if (!match) return null;
        return revealTextMatch(section, root, index, match);
    }

    // The search's first jump keeps the way back, as a link does; the next ones only move on.
    async function revealSearchHit(hit, remember) {
        const token = session;
        while (isNavigatingPage && token === session) await waitNavigationIdle();
        if (!currentBookId || token !== session) return null;
        let occurrence = null;
        let ran = false;
        const show = () => {
            ran = true;
            return explicitly(() => navigate(async () => { occurrence = await showSearchHit(hit); }));
        };
        if (remember) await linkHistory.follow(show);
        if (!ran) await show();
        if (currentBookId && currentSettings.readingMode === 'scroll') void updateScrollWindow();
        return occurrence;
    }

    const bookSearch = createBookSearch({
        input: byId('book-search-input'), clearButton: byId('book-search-clear'), status: byId('book-search-status'),
        results: byId('book-search-results'), contents: tocList,
        bar: searchBar, barQuery: byId('book-search-bar-query'), barCount: byId('book-search-bar-count'),
        previousButton: byId('book-search-prev'), nextButton: byId('book-search-next'),
        listButton: byId('book-search-list'), closeButton: byId('book-search-close'),
        // Local/VPS search on the server, so a large book is not downloaded; Hosting has no server and reads it here.
        remote: () => platform.search && currentBookId
            ? (query, signal) => platform.search(bookRecord(currentBookId), query, signal) : null,
        sections: () => currentBookType === 'epub' ? epubSpine.length : currentBookType === 'pdf' ? totalPdfPages : currentBookId ? 1 : 0,
        sectionText: searchSectionText,
        label: searchLabel,
        unit: count => t(currentBookType === 'pdf' ? 'app.unitPage' : 'app.unitChapter', { count }),
        emptyText: () => t(currentBookType === 'pdf' ? 'app.pdfNoText' : 'app.bookNoText'),
        roots: searchRoots,
        position: () => currentBookType === 'pdf' ? { section: currentPdfPage - 1, char: null } : currentLocator(),
        reveal: revealSearchHit,
        openPanel: () => {
            openSidebar(tocSidebar);
            closeSidebar(settingsSidebar);
        },
        closePanel: () => closeSidebar(tocSidebar)
    });

    // --- Event bindings ---
    function bindReaderEvents() {
        const rememberPdfReadingAnchor = () => {
            if (currentBookType === 'pdf' && !pdfLayoutView.isDragging) pdfReadingAnchor = capturePdfReadingAnchor();
        };

        byId('back-to-library').addEventListener('click', closeReader);
        document.addEventListener('visibilitychange', () => {
            // Phones may never fire pagehide: save as the page goes to the background.
            if (document.visibilityState === 'hidden') flushProgress();
            else void refreshFromAccount();
        });
        window.addEventListener('pagehide', flushProgress);
        window.addEventListener('resize', scheduleRepagination);
        document.fonts.addEventListener('loadingdone', () => {
            fontMetrics.clear();
            if (currentBookType !== 'pdf') scheduleRepagination();
        });
        window.addEventListener('popstate', () => { if (platform.ownerKey()) handleRouting(); });

        window.addEventListener('scroll', () => {
            lastScrollY = window.scrollY;
            navBar.scrolled(lastScrollY);
            loadVisibleAssets();
            rememberPdfReadingAnchor();
            rememberTtsView();
            if (currentBookId && currentSettings.readingMode === 'scroll' && !isNavigatingPage) syncScrollPage();
        }, { passive: true });

        bookViewport.addEventListener('scroll', event => {
            rememberPdfReadingAnchor();
            rememberTtsView();
            if (event.target !== bookViewport || currentBookType === 'pdf') return;
            clearTimeout(pagedAlignTimer);
            pagedAlignTimer = setTimeout(alignPagedScroll, 250);
        }, { passive: true });
        bookViewport.addEventListener('scrollend', event => {
            if (event.target === bookViewport) alignPagedScroll();
        });

        bookContent.addEventListener('scroll', event => {
            if (event.target.closest?.('.reader-object-shell') && !isNavigatingPage) saveCurrentProgress();
            if (event.target.classList?.contains('pdf-original-viewport')) {
                rememberPdfReadingAnchor();
                rememberTtsView();
            }
        }, true);
        // Links inside the book open their target chapter and remember the way back.
        bookContent.addEventListener('click', async event => {
            const link = event.target.closest('a');
            if (!link || !['epub', 'html'].includes(currentBookType) || event.button !== 0 ||
                event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const url = new URL(link.href);
            const index = currentBookType === 'epub'
                ? epubSpine.findIndex(ch => ch.url.split('#')[0] === url.href.split('#')[0])
                : url.hash && (link.getAttribute('href').startsWith('#') || url.href.split('#')[0] === htmlResourceUrl) ? 0 : -1;
            if (index < 0) return;
            event.preventDefault();
            await linkHistory.follow(() => explicitly(() => navigate(async () => {
                await showLocation(index);
                if (url.hash) {
                    const target = document.getElementById(decodeURIComponent(url.hash.slice(1)));
                    if (target && currentSettings.readingMode === 'paged') {
                        const pageTarget = target.closest('.reader-object-shell') || target;
                        localPagedIndex = viewportColumn(pageTarget, bookViewport) ?? localPagedIndex;
                        updatePagedView();
                    } else target?.scrollIntoView();
                    if (target) revealReaderObjectTarget(target);
                }
            })));
        });

        // Page jump & navigation controls
        // On a phone the page number opens the book bar (back to the library, go to page, bookmark) at the bottom.
        pagedIndicator.addEventListener('click', () => {
            if (window.matchMedia('(max-width: 768px)').matches) navBar.show(!navBar.isOpen());
            else openPageJumpModal();
        });
        openPageJumpBtn.addEventListener('click', openPageJumpModal);
        pageJumpClose.addEventListener('click', closePageJumpModal);
        enableBackdropClose(pageJumpModal, closePageJumpModal);
        byId('page-jump-form').addEventListener('submit', async event => {
            event.preventDefault();
            if (!pageJumpInput.reportValidity() || !totalBookPages) return;
            const page = pageJumpInput.valueAsNumber;
            closePageJumpModal();
            await explicitly(() => goToPage(page));
        });
        pageJumpSlider.addEventListener('input', () => { pageJumpInput.value = pageJumpSlider.value; });
        pageJumpInput.addEventListener('input', () => {
            if (pageJumpInput.validity.valid) pageJumpSlider.value = pageJumpInput.value;
        });
        pagedPrevBtn.addEventListener('click', goToPrevPage);
        pagedNextBtn.addEventListener('click', goToNextPage);
        installPageTurns({
            view: readerView, viewport: bookViewport, content: bookContent,
            isPaged: () => !!currentBookId && currentSettings.readingMode === 'paged' && !pdfLayoutView.isDragging,
            turn: direction => direction > 0 ? goToNextPage() : goToPrevPage()
        });

        // Keyboard shortcuts
        window.addEventListener('keydown', event => {
            if (chat?.isOpen()) {
                if (event.key === 'Escape') { event.preventDefault(); chat.close(); return; }
                if (event.target.closest('#personal-ai')) return;
            }
            if (!currentBookId || pdfLayoutView.isDragging || pageJumpModal.open || bookmarkModal.open || readerNotes.open ||
                event.target.closest('input,textarea,select,[contenteditable="true"],[role="separator"],.reader-object-shell,.reader-object-dialog')) return;
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.key === 'Escape') {
                // With the panels already closed, Escape ends a book search (its find bar and highlights).
                const panels = settingsSidebar.classList.contains('open') || tocSidebar.classList.contains('open');
                closeSidebar(settingsSidebar); closeSidebar(tocSidebar); navBar.show(false); speechPanel.setOpen(false);
                if (!panels) bookSearch.close();
                return;
            }
            if (settingsSidebar.classList.contains('open') || tocSidebar.classList.contains('open')) return;
            if (event.key.toLowerCase() === 'g') { event.preventDefault(); openPageJumpModal(); return; }
            if (event.key.toLowerCase() === 'b' && !bookmarkPicker.active) { event.preventDefault(); openBookmarkModal(); return; }
            if (currentSettings.readingMode !== 'paged') return;
            if (event.key === ' ' && event.target.closest('button,a')) return;
            if (['ArrowRight', 'PageDown'].includes(event.key) || (event.key === ' ' && !event.shiftKey)) {
                event.preventDefault(); goToNextPage();
            } else if (['ArrowLeft', 'PageUp'].includes(event.key) || (event.key === ' ' && event.shiftKey)) {
                event.preventDefault(); goToPrevPage();
            }
        });
        // Ctrl+F searches the book, not only the section the browser has; F3 and Ctrl+G go on as in a browser.
        window.addEventListener('keydown', event => {
            if (!currentBookId || readerView.style.display === 'none' || document.querySelector('dialog[open]') || event.altKey) return;
            const command = event.ctrlKey || event.metaKey;
            const key = event.key.toLowerCase();
            if (command && key === 'f') {
                event.preventDefault();
                bookSearch.focus();
            } else if (key === 'f3' || (command && key === 'g')) {
                event.preventDefault();
                bookSearch.step(event.shiftKey ? -1 : 1);
            }
        });

        // Speech & bookmark controls
        ttsPrevious.addEventListener('click', () => readerTts.step(-1));
        ttsNext.addEventListener('click', () => readerTts.step(1));
        ttsClose.addEventListener('click', stopTTS);
        // The browser extension: installed by hand (developer mode), the zip built from the code the site runs.
        const extensionModal = byId('extension-modal');
        const closeExtensionModal = () => { if (extensionModal.open) extensionModal.close(); };
        byId('extension-open')?.addEventListener('click', () => {
            const edge = /\bEdg\//u.test(navigator.userAgent);
            byId('extension-page').textContent = edge ? 'edge://extensions' : 'chrome://extensions';
            byId('extension-origin').textContent = location.origin;
            if (!extensionModal.open) extensionModal.showModal();
        });
        byId('extension-close')?.addEventListener('click', closeExtensionModal);
        if (extensionModal) enableBackdropClose(extensionModal, closeExtensionModal);
        byId('bookmark-toggle').addEventListener('click', openBookmarkModal);
        byId('bookmark-close').addEventListener('click', closeBookmarkModal);
        enableBackdropClose(bookmarkModal, closeBookmarkModal);
        byId('bookmark-place').addEventListener('click', () => {
            // Selected text puts the bookmark at its start; otherwise the next tap chooses.
            const selection = getSelection();
            const range = selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
            closeBookmarkModal();
            if (range && bookContent.contains(range.startContainer)) {
                selection.removeAllRanges();
                void placeBookmark({ node: range.startContainer, offset: range.startOffset });
                return;
            }
            navBar.show(false);
            syncNotice.hide();
            bookmarkPicker.start();
        });
        byId('bookmark-go').addEventListener('click', () => { void goToBookmark(); });
        byId('bookmark-remove').addEventListener('click', removeBookmark);
        bookmarkSavedGo.addEventListener('click', () => {
            closeBookmarkModal();
            void goToStored(storedPositions.get(currentBookId));
        });

        // Bookmark & search highlights follow sections as they mount, reflow and hydrate PDF text.
        new MutationObserver(() => {
            refreshBookmarkHighlight();
            bookSearch.refresh();
        }).observe(bookContent, { childList: true, subtree: true });
    }

    // --- Start ---
    // What a platform's PDF text provider may read or ask of the open book.
    const pdfText = platform.createPdfText({
        content: bookContent,
        states: pdfPageStates,
        layout: pdfLayoutView,
        get session() { return session; },
        get signal() { return sessionAbort.signal; },
        get bookId() { return currentBookId; },
        get isPdf() { return currentBookType === 'pdf'; },
        get originalOnly() { return isOriginalPdfLayout(); },
        get pdfDocument() { return currentPdfDoc; },
        get page() { return currentPdfPage; },
        get pageCount() { return totalPdfPages; },
        get navigating() { return isNavigatingPage; },
        stopSpeech: () => stopTTS(),
        captureAnchor: () => capturePdfReadingAnchor(),
        restoreAnchor: anchor => restorePdfReadingAnchor(anchor),
        followPage: page => linkHistory.follow(() => explicitly(() => goToPage(page))),
        // A derived book of this PDF (its text-layer PDF, or back to the source) opens like any book.
        openEdition: async record => { rememberEdition(record); await openBook(record.id, { exact: true }); },
        // The open PDF's file was written again (its text-layer PDF while a job adds pages). PDF.js reads it by byte
        // ranges, so the old document must not read on in the new file: source views move to a newly opened one.
        reloadDocument: async () => {
            const token = session, previous = currentPdfDoc, book = bookRecord(currentBookId);
            if (currentBookType !== 'pdf' || !book) return;
            const { document: pdf } = await platform.openPdf(book, { signal: sessionAbort.signal });
            if (token !== session) return;
            currentPdfDoc = pdf;
            pdfLayoutView.apply();
            bookSearch.invalidate();
            void previous?.loadingTask?.destroy?.();
        },
        get library() { return globalLibrary; }
    });

    function chatContext() {
        if (!currentBookId) return { bookId: null, canonicalId: null, title: t('nav.library'), text: '' };
        const book = bookRecord(currentBookId);
        const canonicalId = book?.editionKind === 'text-layer' && book.editionOf ? book.editionOf : currentBookId;
        const selection = getSelection();
        const selected = selection && bookContent.contains(selection.anchorNode) && bookContent.contains(selection.focusNode)
            ? selection.toString().trim() : '';
        const selectedSection = selected && selection.getRangeAt(0).startContainer.parentElement?.closest('#book-content > section');
        const index = selectedSection ? Number(selectedSection.dataset.index) :
            currentLocator()?.section ?? (currentBookType === 'pdf' ? currentPdfPage - 1 : currentChapterIndex);
        const section = bookContent.querySelector(':scope > section[data-index="' + index + '"]');
        const root = activeTextRoot(section);
        const page = currentBookType === 'pdf' ? index + 1 : currentGlobalPage;
        const paged = currentSettings.readingMode === 'paged';
        let text = selected;
        let visibleText = '';
        if (root) {
            if (currentBookType === 'pdf') {
                const start = captureReaderTextAnchor(root, bookViewport, paged)?.char || 0;
                visibleText = readerText(root).slice(start, start + 4000).trim();
            } else {
                const visible = pageTexts(root, paged ? bookViewport : null, paged ? page - localPagedIndex : page, page);
                visibleText = (visible.get(page) || '').slice(0, 4000).trim();
            }
            if (!text) text = visibleText;
        }
        const chapterCount = currentBookType === 'epub' && epubSpine[index] ? Math.max(1, chapterCountOf(index)) : 1;
        const localPos = currentBookType === 'epub' && epubSpine[index]
            ? (paged ? localPagedIndex : Math.floor((currentLocator()?.ratio ?? 1) * chapterCount))
            : 0;
        const chapterRatio = currentBookType === 'epub' ? Math.min(1, (localPos + 1) / chapterCount) : 1;
        return {
            bookId: currentBookId,
            canonicalId,
            title: currentBookTitle.textContent,
            page: Math.max(1, Number(page) || 1),
            section: (epubSpine[index] || currentBookType !== 'epub' ? searchLabel(index) : '').slice(0, 300),
            chapterIndex: currentBookType === 'epub' ? index : null,
            chapterRatio,
            chapterEndSnippet: visibleText.slice(-120),
            selected: !!selected,
            text: text.slice(0, 12000),
            truncated: selected.length > 12000
        };
    }

    async function openChatSource(source) {
        if (!currentBookId || !source) return;
        const book = bookRecord(currentBookId);
        const canonicalId = book?.editionKind === 'text-layer' && book.editionOf ? book.editionOf : currentBookId;
        if (source.bookId !== currentBookId && source.bookId !== canonicalId) {
            const params = new URLSearchParams({ from: 'chat' });
            if (source.isPdf && source.page) params.set('page', String(source.page));
            else if (Number.isInteger(source.sectionIndex)) params.set('ch', String(source.sectionIndex));
            if (source.quote) params.set('find', source.quote.slice(0, 80));
            window.open('/book/' + encodeURIComponent(source.bookId) + '?' + params.toString(), '_blank', 'noopener,noreferrer');
            return;
        }
        const sectionIndex = source.isPdf ? Math.max(0, (source.page || 1) - 1) : Math.max(0, source.sectionIndex || 0);
        await linkHistory.follow(() => explicitly(() => navigate(async () => {
            if (source.isPdf) await showLocation(0, sectionIndex, 0);
            else await showLocation(sectionIndex, 0, 0);
            await revealCitation(sectionIndex, source.quote);
        })));
    }

    // Resolve reflowable pages with the same styles, fonts, viewport and layout engine as normal reading.
    // Do not open the book, change the reader's location or write reading progress.
    async function readWikiPages(book, page, signal, progress, { completedOnly = false, includeCompleted = false } = {}) {
        const epub = /\.epub$/i.test(book.fileName);
        const archive = /\.(epub|htmlz|zip)$/i.test(book.fileName);
        const resources = archive ? await platform.openResources(book, signal) : null;
        await resources?.layoutReady;
        const spine = epub && await loadEpubSpineFromResources(url => resources.text(url, signal));
        const main = !epub && resources && (await resources.names()).find(name => /\.html?$/i.test(name));
        if (resources && !epub && !main) throw new Error(t('app.noHtml'));
        const url = main && new URL(main.split('/').map(encodeURIComponent).join('/'), RESOURCE_BASE).href;
        const html = !epub && (resources ? await resources.text(url, signal) : await platform.fetchHtml(book, signal));
        signal.throwIfAborted();
        const key = computeLayoutKey(currentSettings, resources, fontMetrics);
        const pages = [];
        const counts = await measureOffscreenPages({
            bookContent, length: epub ? spine.length : 1, signal, layoutKey: key, epubPagination: createEpubPagination(),
            loadSection: (index, doc) => epub ? buildEpubChapter(resources, spine[index], index, doc, signal)
                : resources ? resources.section(html, url, doc) : makeStandaloneHtmlSection(html, doc),
            isMissingChapter: (index, error) => epub && error.status === 404 && error.url === spine[index].url,
            onPages(section, viewport, start, count) {
                if (!completedOnly) {
                    for (const [number, text] of pageTexts(section, viewport, start, page)) pages.push({ page: number, text });
                }
                progress(Math.min(page, start + count - 1));
                return start + count <= page;
            }
        });
        const total = counts.reduce((sum, n) => sum + n, 0);
        if (total < page) throw new Error(t('app.pagesInLayout', { total }));
        const completedSections = counts.length - Number(total > page);
        if (completedOnly) return completedSections;
        if (includeCompleted) return { completedSections, pages: pages.sort((a, b) => a.page - b.page) };
        return pages.sort((a, b) => a.page - b.page);
    }
    const readerNotes = createReaderNotes({
        byId, platform, content: bookContent, currentBook: () => currentBookId, capture: captureNote, jump: goToNote,
        describe: position => currentBookType === 'epub' ? sectionTitle(position.chapterIndex) : t('common.page', { page: position.globalPage })
    });
    const libraryNotes = createLibraryNotes({
        byId, load: platform.listLibraryNotes, updateNote: platform.updateNote, deleteNote: platform.deleteNote,
        openNote: (id, notePosition) => openBook(id, { notePosition })
    });
    const chat = platform.createChat?.({
        context: chatContext, onAccounts: list => wiki?.setAccounts(list), openSource: openChatSource,
        speech: platform.speech,
        beforeSpeak: () => { if (readerTts?.playing) readerTts.togglePlayPause(); },
        settings: {
            get: key => currentSettings[key],
            set: (key, value) => { currentSettings[key] = value; storeSettings(); }
        }
    });
    const wiki = platform.createWiki?.({ readPages: readWikiPages, connect: () => chat.open() });
    const calls = platform.createCalls?.();
    byId('library-wiki').hidden = !wiki;
    byId('library-calls').hidden = !calls;
    byId('guide-atlas-link').hidden = !wiki;
    byId('guide-atlas-unavailable').hidden = !!wiki;
    byId('library-notes-link').hidden = !platform.listLibraryNotes;
    bindSettingsControls();
    bindReaderEvents();
    applySettings();
    updateUI();

    // React has just written its own texts again; the ones that depend on the open book or the library follow here.
    onLocaleChange(() => {
        uploadQueue.relabel();
        libraryNotify('');
        libraryClassifyStatus.textContent = libraryShelfStatus.textContent = '';
        updateShelfOptions();
        if (globalLibrary.length) void renderLibrary(globalLibrary);
        else if (!libraryControls.hidden) filterLibrary();
        showPageName();
        const book = bookRecord(currentBookId);
        if (!book) return;
        currentBookTitle.textContent = book.title;
        updatePagedIndicator();
        renderToc(book);
        if (bookmarkModal.open) renderBookmarkModal();
        if (pageJumpModal.open && !totalBookPages) pageJumpStatus.textContent = t(paginationFailed ? 'app.countFailed' : 'app.numbering');
    });

    const app = { showAuthError: message => authControls.showError(message) };
    if (!platform.auth) {
        authModal.style.display = 'none';
        userEmailDisplay.style.display = logoutBtn.style.display = 'none';
        byId('library-local-account').hidden = false;
        void handleRouting();
        return app;
    }
    let owner = null;
    platform.auth.onChange(user => {
        // Uploads of the previous account stop before another account's library shows.
        const next = platform.ownerKey();
        if (owner && owner !== next) {
            uploadQueue.cancelOwner(owner);
            chat?.reset();
            libraryNotes.reset();
            libraryToRead.setAttribute('aria-pressed', 'false');
            libraryClassification?.abort();
            libraryClassification = null;
            libraryClassify.disabled = false;
            libraryClassifyStatus.textContent = '';
            libraryShelves = [];
            libraryShelfRevision++;
            libraryShelfFilter.value = 'all';
            updateShelfOptions();
            showShelfForm(false);
            libraryShelfForm.reset();
            libraryShelfStatus.textContent = '';
        }
        owner = next;
        showAccount(!!user);
        if (user) {
            void handleRouting();
            return;
        }
        releaseBook();
        globalLibrary = [];
        libraryTypeFilter.value = 'all';
        librarySearch.value = '';
        clearLibrary();
        libraryView.classList.remove('active');
        libraryView.style.display = readerView.style.display = 'none';
        document.title = APP_TITLE;
    });
    return app;
}
