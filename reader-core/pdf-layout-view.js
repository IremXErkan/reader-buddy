import { live, onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { PdfPageViewer } from './pdf-viewer.js';

// Shared column sizing, splitter interaction, and tiled-original viewer lifetime.
// Page assembly, page text and reading-position persistence stay with the reader.
export function createPdfLayoutView({
    root, getSettings, getDocument, getCurrentPage, getTotalPages, getStates,
    captureAnchor, restoreAnchor, onSettingsChange, onInteraction, onNavigate, onPageJump
}) {
    let zoom; // undefined until the reader picks one
    let horizontalPan = 0;
    let lastPageSize = null;
    let drag = null;
    let suppressClickUntil = 0;
    let destroyed = false;
    const viewerSources = new WeakMap();
    const document = root.ownerDocument;
    const window = document.defaultView;
    const bookViewport = root.closest('#book-viewport');
    let readingFrame = 0;
    let textScrolled = false;
    let reflowing = false;
    let lastWindowTop = window.scrollY;
    let lastBookTop = bookViewport?.scrollTop || 0;
    const observedText = new Map();
    let textZoom = 1;
    let pinch = null;
    let originalPinch = null;
    // A zoomed text wider than the screen pans with this bar above the bottom controls (its own
    // scrollbar lies under them) as well as with a swipe or a sideways wheel.
    // A plain scrollbar: a strip that scrolls a spacer as much wider than itself as the text is.
    const panBar = document.createElement('div');
    panBar.className = 'pdf-pan-bar';
    panBar.setAttribute('aria-hidden', 'true');
    panBar.hidden = true;
    panBar.appendChild(document.createElement('div'));
    document.body.appendChild(panBar);
    let panning = false;
    let panColumn = null;

    // Single document-wide zoom & page bar for "original-only" view (replaces per-page overlays).
    const zoomBar = document.createElement('div');
    zoomBar.className = 'pdf-original-zoom-bar glass-panel';
    zoomBar.setAttribute('aria-hidden', 'true');
    zoomBar.setAttribute('data-tts-ignore', 'true');
    zoomBar.dataset.readerUi = '';
    zoomBar.hidden = true;
    const zoomPageBtn = document.createElement('button');
    zoomPageBtn.type = 'button';
    zoomPageBtn.className = 'mode-btn pdf-zoom-page';
    zoomPageBtn.dataset.pdfPageJump = '';
    live(zoomPageBtn, 'title', () => t('pdfView.jump'));
    zoomPageBtn.setAttribute('aria-hidden', 'true');
    zoomPageBtn.setAttribute('data-tts-ignore', 'true');
    zoomPageBtn.tabIndex = -1;
    zoomPageBtn.addEventListener('click', () => onPageJump?.());
    const zoomSep = document.createElement('span');
    zoomSep.className = 'pdf-zoom-sep';
    zoomSep.setAttribute('aria-hidden', 'true');
    zoomBar.append(zoomPageBtn, zoomSep);
    const makeZoomBtn = (action, label, title) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mode-btn pdf-zoom-btn';
        btn.dataset.pdfZoom = action;
        live(btn, 'textContent', () => t(label));
        live(btn, 'aria-label', () => t(title));
        live(btn, 'title', () => t(title));
        btn.setAttribute('aria-hidden', 'true');
        btn.setAttribute('data-tts-ignore', 'true');
        btn.tabIndex = -1;
        btn.addEventListener('click', () => applySharedZoom(action));
        zoomBar.appendChild(btn);
        return btn;
    };
    const zoomMinus = makeZoomBtn('out', '−', 'pdfView.zoomOut');
    const zoomOutput = document.createElement('output');
    zoomOutput.className = 'pdf-zoom-status';
    zoomOutput.setAttribute('aria-hidden', 'true');
    zoomOutput.setAttribute('data-tts-ignore', 'true');
    zoomBar.appendChild(zoomOutput);
    const zoomPlus = makeZoomBtn('in', '+', 'pdfView.zoomIn');
    makeZoomBtn('fit', 'pdfView.fit', 'pdfView.fitTitle');
    makeZoomBtn('fill', 'pdfView.fill', 'pdfView.fillTitle');
    (root.closest('#reader-view') || document.body).appendChild(zoomBar);
    const stopLocale = onLocaleChange(() => updateZoomBar());

    function activeViewer() {
        const currentPage = getCurrentPage();
        let fallback = null;
        for (const [section, state] of getStates()) {
            const viewer = state.viewer;
            if (!viewer || viewer.destroyed || !viewer.page) continue;
            if (Number(section.dataset.pageIndex) === currentPage) return viewer;
            if (!fallback) fallback = viewer;
        }
        return fallback;
    }

    function updateZoomBar(page = getCurrentPage(), total = getTotalPages?.() || 0) {
        const current = getSettings();
        const active = Boolean(!destroyed && getDocument() && current.pdfLayout === 'original-only');
        zoomBar.hidden = !active;
        if (!active) return;
        const showPage = current.readingMode !== 'paged' && total > 0;
        zoomPageBtn.hidden = !showPage;
        zoomSep.hidden = !showPage;
        if (showPage) zoomPageBtn.textContent = `${page} / ${total}`;
        const viewer = activeViewer();
        const scale = viewer?.scale || (typeof zoom === 'number' ? zoom : 1);
        const mode = zoom === null ? ' · ' + t('pdfView.fit') : (zoom === 'fill' || zoom === undefined) ? ' · ' + t('pdfView.fill') : '';
        zoomOutput.textContent = Math.round(scale * 100) + '%' + mode;
        zoomMinus.disabled = scale <= 0.25;
        zoomPlus.disabled = scale >= 5;
    }

    function applySharedZoom(actionOrValue) {
        if (destroyed || !getDocument()) return;
        const ref = activeViewer();
        const next = ref ? ref.computeZoom(actionOrValue)
            : actionOrValue === 'fit' ? null
                : actionOrValue === 'fill' ? 'fill'
                    : typeof actionOrValue === 'number' && Number.isFinite(actionOrValue)
                        ? Math.min(5, Math.max(0.25, Math.round(actionOrValue * 100) / 100))
                        : (zoom !== undefined ? zoom : 'fill');
        const current = getSettings();
        const continuous = current.pdfLayout === 'original-only' && current.readingMode !== 'paged';
        const oldScale = ref?.scale || 0;
        const anchor = captureAnchor();
        const prevScrollW = continuous ? document.documentElement.scrollWidth : 0;
        const prevMaxX = continuous ? Math.max(0, prevScrollW - window.innerWidth) : 0;
        const centerX = prevMaxX > 0 ? (window.scrollX + window.innerWidth / 2) / prevScrollW : 0.5;
        zoom = next;
        lastPageSize = null;
        for (const [, state] of getStates()) {
            state.viewer?.applyZoom?.(zoom, { suppressScrollAdjust: true });
        }
        const newScale = ref?.scale || activeViewer()?.scale || 0;
        if (continuous && oldScale > 0 && newScale > 0 && Math.abs(newScale / oldScale - 1) > 0.001) {
            const ratio = newScale / oldScale;
            for (const element of root.children) {
                if (element.dataset.loaded !== 'false' || !element.style.height) continue;
                const h = parseFloat(element.style.height);
                if (h > 0) element.style.height = Math.round(h * ratio) + 'px';
            }
        }
        const sized = activeViewer()?.pageViewport;
        if (continuous && sized) lastPageSize = { width: sized.width, height: sized.height };
        restoreAnchor(anchor);
        if (continuous) {
            const nextScrollW = document.documentElement.scrollWidth;
            const nextMaxX = Math.max(0, nextScrollW - window.innerWidth);
            const targetLeft = next === null || next === 'fill' || nextMaxX <= 0
                ? 0 : Math.max(0, Math.min(nextMaxX, centerX * nextScrollW - window.innerWidth / 2));
            if (Math.abs(window.scrollX - targetLeft) > 1) {
                window.scrollTo({ left: targetLeft, top: window.scrollY, behavior: 'instant' });
            }
            for (const [, state] of getStates()) state.viewer?.schedule?.();
        }
        updateZoomBar();
        notify('zoom');
    }

    function readingViewport() {
        if (getSettings().readingMode === 'paged') {
            if (!bookViewport) return null;
            const rect = bookViewport.getBoundingClientRect();
            const top = Math.max(0, rect.top + bookViewport.clientTop);
            const bottom = Math.min(window.innerHeight, rect.top + bookViewport.clientTop + bookViewport.clientHeight);
            return {top, bottom, height: bottom - top};
        }
        return {top: 0, bottom: window.innerHeight, height: window.innerHeight};
    }

    function syncReading(section, state, fromScroll = false, force = false) {
        const source = viewerSources.get(state);
        if (!source || !state.viewer || state.viewer.destroyed || !section.isConnected ||
            !root.contains(section) || (getSettings().readingMode === 'paged' &&
            Number(section.dataset.pageIndex) !== getCurrentPage())) return;
        if (getSettings().pdfLayout === 'original-only') {
            panBar.hidden = true;
            panColumn = null;
            state.viewer.follow?.(null, null);
            return;
        }
        let viewport = readingViewport();
        const text = section.querySelector('.pdf-page-text');
        if (!viewport || !text) return;
        const rect = text.getBoundingClientRect();
        // Stacked on a phone, the original sticks over the top of the reading area.
        const original = section.querySelector('.pdf-page-image-column')?.getBoundingClientRect();
        // A short source page can end above the bottom of its pane. Use the paper, not the empty area
        // below the paper, as the reference for native text placement in side-by-side mode.
        if (original && !stacked() && text.classList.contains('pdf-source-spacing')) {
            const height = Math.min(original.height, state.viewer.surface?.offsetHeight || original.height);
            if (height > 0 && text.style.getPropertyValue('--pdf-paper-height') !== height + 'px') {
                text.style.setProperty('--pdf-paper-height', height + 'px');
            }
        }
        fillText(section, text, viewport, original);
        showPan(text);
        if (original && original.right > rect.left && original.left < rect.right && original.bottom > viewport.top) {
            const top = Math.min(viewport.bottom, original.bottom);
            viewport = {top, bottom: viewport.bottom, height: viewport.bottom - top};
        }
        if (viewport.height <= 0) return;
        if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return;
        if (fromScroll) source.manual = false;
        if (source.manual) return;
        const range = Math.max(0, rect.height - viewport.height);
        const fraction = range ? Math.max(0, Math.min(1, (viewport.top - rect.top) / range)) : 0;
        if (force || fromScroll || source.progress !== fraction) {
            source.progress = fraction;
            state.viewer.setReadingProgress?.(fraction);
        }
    }

    function scheduleReading(fromScroll = false) {
        if (destroyed || drag) return;
        textScrolled ||= fromScroll;
        if (readingFrame) return;
        readingFrame = window.requestAnimationFrame(() => {
            readingFrame = 0;
            const fromScroll = textScrolled;
            textScrolled = false;
            if (!destroyed && !drag) {
                for (const [section, state] of getStates()) syncReading(section, state, fromScroll);
            }
            reflowing = false;
        });
    }

    function windowScroll(event) {
        if (event.target !== document && event.target !== window) return;
        const top = window.scrollY;
        const changed = top !== lastWindowTop;
        lastWindowTop = top;
        if (changed && getSettings().readingMode !== 'paged') scheduleReading(!reflowing);
    }

    function bookScroll(event) {
        if (event.target !== bookViewport) return;
        const top = bookViewport.scrollTop;
        const changed = top !== lastBookTop;
        lastBookTop = top;
        if (changed && getSettings().readingMode === 'paged') scheduleReading(!reflowing);
    }

    function sourceInteraction(event) {
        if (event.type === 'keydown' && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
        const original = event.target.closest?.('.pdf-original-viewport');
        if (!original) return;
        const state = getStates().get(original.closest('.pdf-page'));
        const source = state && viewerSources.get(state);
        if (source) {
            source.manual = true;
            textScrolled = false;
        }
    }

    function showPan(column) {
        if (getSettings().pdfLayout === 'original-only') {
            panBar.hidden = true;
            panColumn = null;
            const section = column?.closest?.('.pdf-page');
            getStates().get(section)?.viewer?.follow?.(null, null);
            return;
        }
        panColumn = column;
        const overflow = column.scrollWidth - column.clientWidth;
        panBar.hidden = overflow < 2;
        if (!panBar.hidden) {
            // Under the text column's visible part; on a phone above the bottom controls.
            const box = column.getBoundingClientRect();
            const bottom = Math.min(box.bottom, stacked() ? window.innerHeight - 68 : readingViewport()?.bottom ?? box.bottom);
            Object.assign(panBar.style, {left: box.left + column.clientLeft + 'px', width: column.clientWidth + 'px',
                top: bottom - panBar.offsetHeight + 'px'});
            panBar.firstChild.style.width = column.scrollWidth / column.clientWidth * panBar.clientWidth + 'px';
            const left = column.scrollLeft / overflow * (panBar.scrollWidth - panBar.clientWidth);
            if (!panning && Math.abs(panBar.scrollLeft - left) > 1) panBar.scrollLeft = left;
        }
        const section = column.closest('.pdf-page');
        const viewer = getStates().get(section)?.viewer;
        const page = column.querySelector(':scope > .pdf-placed-page');
        if (page) {
            const box = page.getBoundingClientRect();
            const center = (column.getBoundingClientRect().left + column.clientWidth / 2 - box.left) / box.width;
            viewer?.follow?.(Math.round(box.width), Math.round(center * 1000) / 1000);
        } else viewer?.follow?.(null, null);
    }
    panBar.addEventListener('scroll', () => {
        const range = panBar.scrollWidth - panBar.clientWidth;
        if (!panColumn?.isConnected || range <= 0) return;
        panning = true;
        panColumn.scrollLeft = panBar.scrollLeft / range * (panColumn.scrollWidth - panColumn.clientWidth);
        requestAnimationFrame(() => { panning = false; });
    }, {passive: true});
    function columnScroll(event) {
        if (event.target === panColumn) showPan(panColumn);
    }

    // The placed (white page) text's size: its fitted size, or the reader's zoom when larger.
    const fillZoom = section => Number(section?.dataset.fillZoom) || 1;
    const pageZoom = section => textZoom > 1 ? Math.max(textZoom, fillZoom(section)) : fillZoom(section);
    function setPageZoom(section) {
        const zoom = pageZoom(section);
        section.style.setProperty('--pdf-page-zoom', zoom);
        section.toggleAttribute('data-text-zoomed', zoom > 1.001);
    }

    // Where the page's words and pictures lie across its width (pdf-reader.js), with a little room.
    function textSpan(page) {
        const span = page.textSpan;
        return span ? {left: Math.max(0, span.left - 0.015), right: Math.min(1, span.right + 0.015)} : {left: 0, right: 1};
    }

    // The placed text and the original show the page at one size (the original follows it in
    // showPan). Side by side, both are as wide as the narrower column, then grow towards the
    // screen's height as far as cropping only the white margins allows, the words centred.
    // Stacked on a phone, the text grows to fill the room under the original (16px top padding,
    // the 20px splitter, 76px clear of the bottom controls) and pans sideways when wider.
    function fillText(section, text, viewport, original) {
        if (getSettings().pdfLayout === 'original-only') return;
        const page = text.querySelector(':scope > .pdf-placed-page');
        const source = section.querySelector('.pdf-original-viewport');
        let fill = 1;
        let span = null;
        if (page?.offsetWidth && original && source) {
            const width = page.offsetWidth / pageZoom(section);
            const aspect = page.offsetHeight / page.offsetWidth;
            if (stacked()) fill = Math.max(1, (viewport.height - original.height - 112) / (aspect * width));
            else {
                span = textSpan(page);
                const column = Math.min(width, source.clientWidth);
                const tall = (viewport.height - 40) / aspect;
                fill = Math.max(column, Math.min(tall, column / (span.right - span.left))) / width;
            }
        }
        const changed = Math.abs(fill - fillZoom(section)) >= 0.005;
        if (changed) section.dataset.fillZoom = fill;
        setPageZoom(section);
        if (changed && span && textZoom <= 1 && text.scrollWidth > text.clientWidth) {
            // Centre the words: equal margins cropped on both sides.
            const pageBox = page.getBoundingClientRect();
            const middle = pageBox.left - text.getBoundingClientRect().left + text.scrollLeft + (span.left + span.right) / 2 * pageBox.width;
            text.scrollLeft = middle - text.clientWidth / 2;
            showPan(text);
        }
    }

    // Zoom the placed (white page) text around a point; its scroller pans sideways, the page scrolls down.
    function zoomText(next, target, x, y) {
        const page = target.closest?.('.pdf-placed-page');
        const column = page?.closest('.pdf-page-text');
        const section = page?.closest('.pdf-page');
        next = next < 1.05 ? 1 : Math.min(4, next);
        if (!column || next === textZoom) return;
        const before = pageZoom(section);
        textZoom = next;
        const ratio = pageZoom(section) / before;
        const box = column.getBoundingClientRect();
        const below = (y - page.getBoundingClientRect().top) * (ratio - 1);
        setPageZoom(section);
        column.scrollLeft = (column.scrollLeft + x - box.left) * ratio - (x - box.left);
        if (getSettings().readingMode === 'paged') bookViewport?.scrollBy(0, below);
        else window.scrollBy(0, below);
        reflow();
    }

    function textWheel(event) {
        if (!event.ctrlKey || !event.target.closest?.('.pdf-placed-page')) return;
        event.preventDefault();
        const current = Math.max(1, pageZoom(event.target.closest('.pdf-page')));
        zoomText(current * Math.exp(-event.deltaY * 0.002), event.target, event.clientX, event.clientY);
    }

    function spread(touches) {
        return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    }

    function touchStart(event) {
        pinch = event.touches.length === 2 && event.target.closest?.('.pdf-placed-page')
            ? {target: event.target, distance: spread(event.touches),
                zoom: Math.max(1, pageZoom(event.target.closest('.pdf-page')))} : null;
    }

    function touchMove(event) {
        if (!pinch || event.touches.length !== 2) return;
        event.preventDefault();
        const [a, b] = event.touches;
        zoomText(pinch.zoom * spread(event.touches) / pinch.distance, pinch.target,
            (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    }

    function touchEnd(event) {
        if (event.touches.length < 2) pinch = null;
    }

    function reflow() {
        reflowing = true;
        scheduleReading();
    }

    const resizeObserver = new window.ResizeObserver(reflow);
    resizeObserver.observe(root);
    if (bookViewport) resizeObserver.observe(bookViewport);

    function splitBounds(columns) {
        const columnWidth = columns.clientWidth;
        const width = Math.max(1, columnWidth - 40);
        const minimum = columnWidth ? Math.min(0.49, Math.max(0.2, 220 / width)) : 0.2;
        return {minimum, maximum: 1 - minimum, width};
    }

    // A phone stacks the original over the text (pdf-layout.css); the splitter then sets its height.
    const stackedQuery = window.matchMedia('(max-width: 768px)');
    const stacked = () => stackedQuery.matches;
    const SOURCE_RATIO = {minimum: 0.15, maximum: 0.7};

    const isSplitLayout = layout => layout === 'text-right' || layout === 'text-left';

    function settings() {
        const current = getSettings();
        const share = Number(current.pdfSourceRatio);
        current.pdfSourceRatio = Number.isFinite(share) ? Math.max(SOURCE_RATIO.minimum, Math.min(SOURCE_RATIO.maximum, share)) : 0.3;
        root.style.setProperty('--pdf-source-share', current.pdfSourceRatio);
        if (!['text-only', 'text-right', 'text-left', 'original-only'].includes(current.pdfLayout)) current.pdfLayout = 'text-right';
        const ratio = Number(current.pdfTextRatio);
        current.pdfTextRatio = Number.isFinite(ratio) ? Math.max(0.2, Math.min(0.8, ratio)) : 0.535;
        root.dataset.pdfLayout = current.pdfLayout;
        return current;
    }

    function notify(type) {
        onInteraction?.({type, isDragging: !!drag});
    }

    function finishDrag() {
        const active = drag;
        if (!active) return;
        drag = null;
        if (active.splitter.hasPointerCapture(active.pointerId)) active.splitter.releasePointerCapture(active.pointerId);
        root.ownerDocument.documentElement.classList.remove('pdf-split-dragging');
        suppressClickUntil = performance.now() + 350;
        if (getSettings().pdfTextRatio !== active.startRatio || getSettings().pdfSourceRatio !== active.startShare) onSettingsChange?.();
        notify('drag-end');
        reflow();
    }

    function dispose(section, state) {
        if (drag && section.contains(drag.splitter)) finishDrag();
        state.viewer?.destroy();
        state.viewer = null;
        viewerSources.delete(state);
        const text = observedText.get(section);
        if (text) resizeObserver.unobserve(text);
        observedText.delete(section);
        section.querySelector('.pdf-page-image-column')?.replaceChildren();
    }

    function syncState(section, state, current) {
        const columns = section.querySelector('.pdf-page-columns');
        const column = section.querySelector('.pdf-page-image-column');
        if (!columns || !column || !section.isConnected || !root.contains(section)) {
            dispose(section, state);
            return;
        }
        const bounds = splitBounds(columns);
        const text = section.querySelector('.pdf-page-text');
        const originalOnly = current.pdfLayout === 'original-only';
        if (text) {
            // Keep a single accessibility/Edge-Read-Aloud text copy: in original-only mode the
            // light-DOM PDF.js text layer is read, while .pdf-page-text stays hidden for mapping.
            if (originalOnly) text.setAttribute('aria-hidden', 'true');
            else text.removeAttribute('aria-hidden');
        }
        if (originalOnly) {
            panBar.hidden = true;
            panColumn = null;
        }
        if (text && observedText.get(section) !== text) {
            const previous = observedText.get(section);
            if (previous) resizeObserver.unobserve(previous);
            observedText.set(section, text);
            resizeObserver.observe(text);
        }
        const textRatio = Math.max(bounds.minimum, Math.min(bounds.maximum, current.pdfTextRatio));
        const leftRatio = current.pdfLayout === 'text-left' ? textRatio : 1 - textRatio;
        columns.style.setProperty('--pdf-left-fr', leftRatio + 'fr');
        columns.style.setProperty('--pdf-right-fr', (1 - leftRatio) + 'fr');
        const splitter = columns.querySelector('.pdf-splitter');
        if (splitter && stacked()) {
            splitter.setAttribute('aria-orientation', 'horizontal');
            splitter.setAttribute('aria-valuemin', SOURCE_RATIO.minimum * 100);
            splitter.setAttribute('aria-valuemax', SOURCE_RATIO.maximum * 100);
            splitter.setAttribute('aria-valuenow', Math.round(current.pdfSourceRatio * 100));
            live(splitter, 'aria-valuetext', () => t('pdfView.sourceHeight', { percent: Math.round(current.pdfSourceRatio * 100) }));
        } else if (splitter) {
            splitter.setAttribute('aria-orientation', 'vertical');
            splitter.setAttribute('aria-valuemin', Math.round(bounds.minimum * 100));
            splitter.setAttribute('aria-valuemax', Math.round(bounds.maximum * 100));
            splitter.setAttribute('aria-valuenow', Math.round(leftRatio * 100));
            live(splitter, 'aria-valuetext', () => t('pdfView.textWidth', { percent: Math.round(textRatio * 100) }));
        }
        const pdfDocument = getDocument();
        const pageNumber = Number(section.dataset.pageIndex);
        const wanted = pdfDocument && current.pdfLayout !== 'text-only' &&
            (current.readingMode !== 'paged' || pageNumber === getCurrentPage());
        const source = viewerSources.get(state);
        if (!wanted || (state.viewer && (state.viewer.destroyed || source?.document !== pdfDocument || source?.page !== pageNumber))) {
            dispose(section, state);
        }
        if (!wanted) return;
        const continuous = originalOnly && current.readingMode !== 'paged';
        const effectiveZoom = zoom !== undefined ? zoom : 'fill';
        if (!state.viewer) {
            // Capture scrolls whose browser event has not fired yet before a
            // replacement viewer reads the shared session preference.
            for (const [, candidate] of getStates()) candidate.viewer?.captureHorizontalPan?.();
            const source = {document: pdfDocument, page: pageNumber, progress: null, manual: false};
            viewerSources.set(state, source);
            const ViewerClass = window.PdfPageViewer || PdfPageViewer;
            state.viewer = new ViewerClass(column, pdfDocument, pageNumber, {
                // The original fills its width, as wide as the text page, until the reader picks a zoom.
                zoom: effectiveZoom,
                onZoom: value => {
                    if (getSettings().pdfLayout === 'original-only') {
                        applySharedZoom(value);
                        return;
                    }
                    zoom = value;
                    for (const [, other] of getStates()) {
                        if (other.viewer && other.viewer !== state.viewer && !other.viewer.destroyed) {
                            other.viewer.applyZoom?.(zoom);
                        }
                    }
                    notify('zoom');
                }, onNavigate,
                onLayout: () => {
                    if (destroyed || drag || viewerSources.get(state) !== source) return;
                    const s = getSettings();
                    if (s.pdfLayout === 'original-only') {
                        if (s.readingMode !== 'paged' && state.viewer?.pageViewport) {
                            lastPageSize = { width: state.viewer.pageViewport.width, height: state.viewer.pageViewport.height };
                        }
                        updateZoomBar();
                        return;
                    }
                    syncReading(section, state, false, true);
                },
                horizontalPan,
                onHorizontalPan: fraction => {
                    if (!destroyed && viewerSources.get(state) === source) horizontalPan = fraction;
                },
                textSource: section.dataset.textSource,
                readable: originalOnly,
                continuous,
                sharedZoom: originalOnly,
                initialSize: continuous ? lastPageSize : null
            });
            syncReading(section, state);
        } else {
            state.viewer.setSource?.(section.dataset.textSource);
            state.viewer.setReadable?.(originalOnly);
            state.viewer.setSharedZoom?.(originalOnly);
            state.viewer.setContinuous?.(continuous);
            if (state.viewer.zoom !== effectiveZoom) {
                state.viewer.applyZoom?.(effectiveZoom, { suppressScrollAdjust: true });
            }
            if (originalOnly) state.viewer.follow?.(null, null);
            state.viewer.schedule();
        }
        scheduleReading();
    }

    function apply() {
        if (destroyed) return;
        reflow();
        const current = settings();
        if (drag && (!isSplitLayout(current.pdfLayout) || !drag.splitter.isConnected ||
            (current.readingMode === 'paged' && Number(drag.splitter.closest('.pdf-page').dataset.pageIndex) !== getCurrentPage()))) finishDrag();
        for (const [section, state] of getStates()) syncState(section, state, current);
        updateZoomBar();
    }

    function sync(section, state) {
        if (!destroyed) {
            syncState(section, state, settings());
            updateZoomBar();
        }
    }

    function setRatio(ratio, anchor) {
        getSettings().pdfTextRatio = ratio;
        apply();
        restoreAnchor(anchor);
    }

    function getSplitter(event) {
        return event.target.closest?.('.pdf-splitter');
    }

    function pointerDown(event) {
        const splitter = getSplitter(event);
        if (!splitter || event.button !== 0 || drag || !isSplitLayout(getSettings().pdfLayout)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        root.ownerDocument.defaultView.getSelection()?.removeAllRanges();
        splitter.focus({preventScroll: true});
        drag = {splitter, pointerId: event.pointerId, anchor: captureAnchor(), startRatio: getSettings().pdfTextRatio,
            startShare: getSettings().pdfSourceRatio};
        splitter.setPointerCapture(event.pointerId);
        root.ownerDocument.documentElement.classList.add('pdf-split-dragging');
        notify('drag-start');
    }

    function setShare(share, anchor) {
        getSettings().pdfSourceRatio = Math.max(SOURCE_RATIO.minimum, Math.min(SOURCE_RATIO.maximum, share));
        apply();
        restoreAnchor(anchor);
    }

    function pointerMove(event) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (stacked()) {
            const viewport = readingViewport();
            if (viewport?.height > 0) setShare((event.clientY - viewport.top) / window.innerHeight, drag.anchor);
            return;
        }
        const columns = drag.splitter.parentElement;
        const bounds = splitBounds(columns);
        const left = (event.clientX - columns.getBoundingClientRect().left - 20) / bounds.width;
        const textRatio = getSettings().pdfLayout === 'text-left' ? left : 1 - left;
        setRatio(Math.max(bounds.minimum, Math.min(bounds.maximum, textRatio)), drag.anchor);
    }

    function pointerEnd(event) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        finishDrag();
    }

    function click(event) {
        if (getSplitter(event) || drag || (performance.now() < suppressClickUntil &&
            !event.target.closest?.('button, a, input, select, textarea'))) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }

    function keyDown(event) {
        const splitter = getSplitter(event);
        if (!splitter || !isSplitLayout(getSettings().pdfLayout)) return;
        if (stacked() && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            const previous = settings().pdfSourceRatio;
            const step = (event.key === 'ArrowDown' ? 1 : -1) * (event.shiftKey ? 0.1 : 0.02);
            setShare(event.key === 'Home' ? SOURCE_RATIO.minimum : event.key === 'End' ? SOURCE_RATIO.maximum : previous + step, captureAnchor());
            if (getSettings().pdfSourceRatio !== previous) onSettingsChange?.();
            notify('keyboard');
            return;
        }
        if (!splitter || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const current = settings();
        const bounds = splitBounds(splitter.parentElement);
        const textLeft = current.pdfLayout === 'text-left';
        const ratio = Math.max(bounds.minimum, Math.min(bounds.maximum, current.pdfTextRatio));
        const left = textLeft ? ratio : 1 - ratio;
        const next = event.key === 'Home' ? bounds.minimum : event.key === 'End' ? bounds.maximum
            : left + (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 0.1 : 0.02);
        const clamped = Math.max(bounds.minimum, Math.min(bounds.maximum, next));
        const previous = current.pdfTextRatio;
        setRatio(textLeft ? clamped : 1 - clamped, captureAnchor());
        if (getSettings().pdfTextRatio !== previous) onSettingsChange?.();
        notify('keyboard');
    }

    function originalWheel(event) {
        if ((!event.ctrlKey && !event.metaKey) || !getDocument() || getSettings().pdfLayout !== 'original-only') return;
        event.preventDefault();
        applySharedZoom(event.deltaY < 0 ? 'in' : 'out');
    }

    function originalKeyDown(event) {
        if (!getDocument() || getSettings().pdfLayout !== 'original-only') return;
        const target = event.target;
        if (target?.closest?.('input, textarea, select, [contenteditable="true"], dialog[open]')) return;
        if (!event.ctrlKey && !event.metaKey) return;
        if (event.key === '+' || event.key === '=' || event.key === 'Add') {
            event.preventDefault();
            applySharedZoom('in');
        } else if (event.key === '-' || event.key === '_' || event.key === 'Subtract') {
            event.preventDefault();
            applySharedZoom('out');
        } else if (event.key === '0') {
            event.preventDefault();
            applySharedZoom('fit');
        }
    }

    function originalTouchStart(event) {
        if (event.touches.length !== 2 || !getDocument() || getSettings().pdfLayout !== 'original-only') {
            originalPinch = null;
            return;
        }
        originalPinch = { distance: spread(event.touches), scale: activeViewer()?.scale || 1 };
    }

    function originalTouchMove(event) {
        if (!originalPinch || event.touches.length !== 2) return;
        event.preventDefault();
        const target = Math.min(5, Math.max(0.25,
            Math.round(originalPinch.scale * spread(event.touches) / originalPinch.distance * 20) / 20));
        const current = activeViewer()?.scale || originalPinch.scale;
        if (Math.abs(target - current) >= 0.05) applySharedZoom(target);
    }

    function originalTouchEnd(event) {
        if (event.touches.length < 2) originalPinch = null;
    }

    const listeners = [
        ['pointerdown', pointerDown], ['pointermove', pointerMove],
        ['pointerup', pointerEnd], ['pointercancel', pointerEnd], ['lostpointercapture', pointerEnd],
        ['click', click], ['keydown', keyDown]
    ];
    for (const [name, handler] of listeners) root.addEventListener(name, handler, true);
    root.ownerDocument.defaultView.addEventListener('blur', finishDrag);
    root.addEventListener('pointerdown', sourceInteraction, true);
    root.addEventListener('wheel', sourceInteraction, {capture: true, passive: true});
    root.addEventListener('keydown', sourceInteraction, true);
    window.addEventListener('scroll', windowScroll, {passive: true});
    window.addEventListener('resize', reflow);
    window.addEventListener('keydown', originalKeyDown);
    bookViewport?.addEventListener('scroll', bookScroll, {passive: true});
    root.addEventListener('wheel', textWheel, {passive: false});
    root.addEventListener('wheel', originalWheel, {passive: false});
    root.addEventListener('scroll', columnScroll, {capture: true, passive: true});
    root.addEventListener('touchstart', touchStart, {passive: true});
    root.addEventListener('touchmove', touchMove, {passive: false});
    root.addEventListener('touchend', touchEnd);
    root.addEventListener('touchcancel', touchEnd);
    root.addEventListener('touchstart', originalTouchStart, {passive: true});
    root.addEventListener('touchmove', originalTouchMove, {passive: false});
    root.addEventListener('touchend', originalTouchEnd);
    root.addEventListener('touchcancel', originalTouchEnd);

    function reset() {
        finishDrag();
        for (const [section, state] of getStates()) dispose(section, state);
        if (readingFrame) window.cancelAnimationFrame(readingFrame);
        readingFrame = 0;
        textScrolled = false;
        reflowing = false;
        lastWindowTop = window.scrollY;
        lastBookTop = bookViewport?.scrollTop || 0;
        zoom = undefined;
        lastPageSize = null;
        horizontalPan = 0;
        textZoom = 1;
        pinch = null;
        originalPinch = null;
        panColumn = null;
        panBar.hidden = true;
        zoomBar.hidden = true;
        suppressClickUntil = 0;
    }

    function destroy() {
        if (destroyed) return;
        reset();
        destroyed = true;
        stopLocale();
        for (const [name, handler] of listeners) root.removeEventListener(name, handler, true);
        root.ownerDocument.defaultView.removeEventListener('blur', finishDrag);
        resizeObserver.disconnect();
        root.removeEventListener('pointerdown', sourceInteraction, true);
        root.removeEventListener('wheel', sourceInteraction, true);
        root.removeEventListener('keydown', sourceInteraction, true);
        window.removeEventListener('scroll', windowScroll);
        window.removeEventListener('resize', reflow);
        window.removeEventListener('keydown', originalKeyDown);
        bookViewport?.removeEventListener('scroll', bookScroll);
        root.removeEventListener('wheel', textWheel);
        root.removeEventListener('wheel', originalWheel);
        root.removeEventListener('scroll', columnScroll, true);
        panBar.remove();
        zoomBar.remove();
        root.removeEventListener('touchstart', touchStart);
        root.removeEventListener('touchmove', touchMove);
        root.removeEventListener('touchend', touchEnd);
        root.removeEventListener('touchcancel', touchEnd);
        root.removeEventListener('touchstart', originalTouchStart);
        root.removeEventListener('touchmove', originalTouchMove);
        root.removeEventListener('touchend', originalTouchEnd);
        root.removeEventListener('touchcancel', originalTouchEnd);
    }

    return {apply, sync, dispose, finishDrag, reset, destroy, updatePage: updateZoomBar, get isDragging() { return !!drag; }};
}

export function createPdfPage(pageNumber, targetDocument = globalThis.document) {
    const section = targetDocument.createElement('section');
    section.id = 'pdf-page-' + pageNumber;
    section.className = 'pdf-page';
    section.dataset.pageIndex = pageNumber;
    section.dataset.index = pageNumber - 1;
    section.dataset.loaded = 'true';
    section.setAttribute('role', 'region');
    live(section, 'aria-label', () => t('common.page', { page: pageNumber }));
    const text = targetDocument.createElement('div');
    text.className = 'pdf-page-text';
    text.id = 'pdf-text-' + pageNumber;
    live(text, 'aria-label', () => t('pdfView.text'));
    text.setAttribute('role', 'region');
    const comparison = targetDocument.createElement('div');
    comparison.className = 'pdf-page-comparison';
    const columns = targetDocument.createElement('div');
    columns.className = 'pdf-page-columns';
    const imageColumn = targetDocument.createElement('div');
    imageColumn.className = 'pdf-page-image-column';
    const splitter = targetDocument.createElement('div');
    splitter.className = 'pdf-splitter';
    splitter.tabIndex = 0;
    splitter.setAttribute('role', 'separator');
    splitter.setAttribute('aria-orientation', 'vertical');
    live(splitter, 'aria-label', () => t('pdfView.splitter'));
    splitter.setAttribute('aria-controls', text.id);
    columns.append(imageColumn, splitter, text);
    comparison.appendChild(columns);
    section.appendChild(comparison);
    return section;
}
