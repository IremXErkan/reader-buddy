import { live, t } from '../frontend/src/i18n/index.js';
import { PdfSourceSelection } from './pdf-source-selection.mjs';
import { pageHref, resolvePdfDestPage, safePdfUrl, transformRect } from './pdf-layout-core.mjs';

// Render only visible tiles at the current zoom and device pixel ratio. The page
// surface can grow to 500% without allocating a page-sized high-resolution canvas.
export class PdfPageViewer {
    constructor(column, pdfDocument, pageNumber, {zoom = null, onZoom, onNavigate, onLayout,
        horizontalPan = 0, onHorizontalPan, textSource = null, readable = false,
        continuous = false, sharedZoom = false, initialSize = null} = {}) {
        this.column = column;
        this.zoom = zoom;
        this.onZoom = onZoom;
        this.onNavigate = onNavigate;
        this.onLayout = onLayout;
        this.horizontalPan = Math.max(0, Math.min(1, horizontalPan));
        this.onHorizontalPan = onHorizontalPan;
        this.horizontalOverflow = 0;
        this.horizontalPosition = 0;
        this.pdfDocument = pdfDocument;
        this.readable = Boolean(readable);
        this.continuous = Boolean(continuous);
        this.sharedZoom = Boolean(sharedZoom);
        this.suppressScrollAdjust = false;
        this.speechBlock = null;
        this.speechBlockBox = null;
        this.tiles = new Map();
        this.links = [];
        this.destroyed = false;
        this.generation = 0;
        this.frame = 0;
        this.ratio = window.devicePixelRatio || 1;
        this.viewport = document.createElement('div');
        this.viewport.className = 'pdf-original-viewport';
        this.viewport.tabIndex = 0;
        this.viewport.setAttribute('role', 'region');
        live(this.viewport, 'aria-label', () => t('pdfView.pageAria', { page: pageNumber }));
        this.surface = document.createElement('div');
        this.surface.className = 'pdf-original-surface';
        if (this.continuous && initialSize?.width > 0 && initialSize?.height > 0) {
            this.surface.style.width = initialSize.width + 'px';
            this.surface.style.height = initialSize.height + 'px';
        }
        this.linkLayer = document.createElement('div');
        this.linkLayer.className = 'pdf-link-layer';
        live(this.linkLayer, 'aria-label', () => t('pdfView.links'));
        this.surface.appendChild(this.linkLayer);
        this.viewport.appendChild(this.surface);

        this.footer = document.createElement('div');
        this.footer.className = 'pdf-image-footer';
        this.footer.setAttribute('aria-hidden', 'true');
        this.footer.setAttribute('data-tts-ignore', 'true');

        this.sourceBadge = document.createElement('span');
        this.sourceBadge.className = 'pdf-source-badge';
        this.sourceBadge.setAttribute('aria-hidden', 'true');
        this.sourceBadge.setAttribute('data-tts-ignore', 'true');
        this.setSource(textSource);
        this.footer.appendChild(this.sourceBadge);

        this.controls = document.createElement('div');
        this.controls.className = 'pdf-zoom-controls';
        this.controls.setAttribute('aria-hidden', 'true');
        this.controls.setAttribute('data-tts-ignore', 'true');
        const button = (action, label, title) => {
            const element = document.createElement('button');
            element.type = 'button';
            element.className = 'mode-btn pdf-zoom-btn';
            element.dataset.pdfZoom = action;
            live(element, 'textContent', () => t(label));
            live(element, 'aria-label', () => t(title));
            live(element, 'title', () => t(title));
            element.setAttribute('aria-hidden', 'true');
            element.setAttribute('data-tts-ignore', 'true');
            element.tabIndex = -1;
            element.addEventListener('click', () => this.setZoom(action));
            this.controls.appendChild(element);
            return element;
        };
        this.minus = button('out', '−', 'pdfView.zoomOut');
        this.output = document.createElement('output');
        this.output.className = 'pdf-zoom-status';
        this.output.setAttribute('aria-hidden', 'true');
        this.output.setAttribute('data-tts-ignore', 'true');
        this.controls.appendChild(this.output);
        this.plus = button('in', '+', 'pdfView.zoomIn');
        button('fit', 'pdfView.fit', 'pdfView.fitTitle');
        button('fill', 'pdfView.fill', 'pdfView.fillColumnTitle');
        this.footer.appendChild(this.controls);

        this.status = document.createElement('div');
        this.status.className = 'pdf-render-status';
        this.status.setAttribute('role', 'status');
        this.status.setAttribute('aria-hidden', 'true');
        this.status.setAttribute('data-tts-ignore', 'true');
        live(this.status, 'textContent', () => t('pdfView.preparing'));
        column.replaceChildren(this.viewport, this.footer, this.status);
        this.schedule = () => {
            if (!this.frame && !this.destroyed) this.frame = requestAnimationFrame(() => {
                this.frame = 0;
                this.renderVisible();
            });
        };
        this.scroll = () => {
            this.captureHorizontalPan();
            this.schedule();
        };
        this.viewport.addEventListener('scroll', this.scroll, {passive: true});
        // Capture also covers the paged book viewport and mobile comparison pane.
        window.addEventListener('scroll', this.schedule, {capture: true, passive: true});
        window.addEventListener('resize', this.schedule);
        this.resizeObserver = new ResizeObserver(this.schedule);
        this.resizeObserver.observe(this.viewport);
        this.viewport.addEventListener('keydown', event => {
            if (this.sharedZoom) return;
            if (event.ctrlKey || event.metaKey) {
                if (event.key === '+' || event.key === '=' || event.key === 'Add') {
                    event.preventDefault();
                    this.setZoom('in');
                } else if (event.key === '-' || event.key === '_' || event.key === 'Subtract') {
                    event.preventDefault();
                    this.setZoom('out');
                } else if (event.key === '0') {
                    event.preventDefault();
                    this.setZoom('fit');
                }
            } else if (event.key === '+' || event.key === '=') {
                event.preventDefault();
                this.setZoom('in');
            } else if (event.key === '-' || event.key === '_') {
                event.preventDefault();
                this.setZoom('out');
            }
        });
        this.viewport.addEventListener('wheel', event => {
            if (this.sharedZoom) return;
            if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                this.setZoom(event.deltaY < 0 ? 'in' : 'out');
            }
        }, { passive: false });
        let pinchDist = 0;
        let pinchScale = 1;
        this.viewport.addEventListener('touchstart', event => {
            if (this.sharedZoom) return;
            if (event.touches.length === 2) {
                const [t1, t2] = event.touches;
                pinchDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
                pinchScale = this.scale || 1;
            }
        }, { passive: true });
        this.viewport.addEventListener('touchmove', event => {
            if (this.sharedZoom) return;
            if (event.touches.length === 2 && pinchDist > 0) {
                event.preventDefault();
                const [t1, t2] = event.touches;
                const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
                const factor = dist / pinchDist;
                const target = Math.min(5, Math.max(0.25, Math.round(pinchScale * factor * 20) / 20));
                if (Math.abs(target - this.scale) >= 0.05) {
                    this.zoom = target;
                    this.onZoom?.(target);
                    this.layout();
                    this.schedule();
                }
            }
        }, { passive: false });
        this.viewport.addEventListener('touchend', event => {
            if (event.touches.length < 2) pinchDist = 0;
        }, { passive: true });
        let resolveSize;
        this.sizeReady = new Promise(resolve => { resolveSize = resolve; });
        this.pageReady = pdfDocument.getPage(pageNumber).then(page => {
            if (this.destroyed) { resolveSize(false); return false; }
            this.page = page;
            this.base = page.getViewport({scale: 96 / 72});
            this.layout();
            resolveSize(true);
            this.selection = new PdfSourceSelection(this, { readable: this.readable });
            void this.loadLinks();
            this.schedule();
            return this.selection.ready;
        }).catch(error => {
            resolveSize(false);
            if (!this.destroyed) this.showError(error);
            return false;
        });
        this.ready = this.pageReady;
    }

    setContinuous(next) {
        const continuous = Boolean(next);
        if (continuous === this.continuous) return;
        this.continuous = continuous;
        if (!this.destroyed && this.page) {
            this.layout();
            this.schedule();
        }
    }

    setSharedZoom(next) {
        this.sharedZoom = Boolean(next);
    }

    computeZoom(action) {
        if (typeof action === 'number' && Number.isFinite(action)) {
            return Math.min(5, Math.max(0.25, Math.round(action * 100) / 100));
        }
        if (action === 'fit') return null;
        if (action === 'fill') return 'fill';
        const base = this.scale || 1;
        return Math.min(5, Math.max(0.25, Math.round(base * (action === 'in' ? 1.1 : 1 / 1.1) * 100) / 100));
    }

    applyZoom(nextZoom, { suppressScrollAdjust = false } = {}) {
        if (this.destroyed) return;
        this.zoom = nextZoom;
        if (!this.page) return;
        const previous = this.suppressScrollAdjust;
        this.suppressScrollAdjust = suppressScrollAdjust;
        try {
            this.layout();
            this.schedule();
        } finally {
            this.suppressScrollAdjust = previous;
        }
    }

    get textLayerRoot() {
        return this.selection?.readable ? this.selection.layer : null;
    }

    setReadable(next) {
        if (this.destroyed) return Promise.resolve(false);
        const readable = Boolean(next);
        if (readable === this.readable) return this.ready;
        this.readable = readable;
        if (!this.readable) this.markSpeechBlock(null);
        if (this.selection) {
            this.ready = this.selection.setReadable(this.readable);
        } else {
            this.ready = this.pageReady.then(() => {
                if (this.destroyed || !this.selection) return false;
                return this.selection.setReadable(this.readable);
            });
        }
        return this.ready;
    }

    markSpeechBlock(block) {
        this.speechBlock = block?.isConnected ? block : null;
        this.positionSpeechBlock();
    }

    positionSpeechBlock() {
        const block = this.speechBlock;
        if (this.destroyed || !block?.isConnected || !this.surface.contains(block)) {
            this.speechBlock = null;
            this.speechBlockBox?.remove();
            this.speechBlockBox = null;
            return;
        }
        let rect = block.getBoundingClientRect();
        // A block with no box of its own (display: contents around absolute spans) covers its contents.
        if (!rect.width) {
            const range = this.surface.ownerDocument.createRange();
            range.selectNodeContents(block);
            rect = range.getBoundingClientRect();
        }
        const surfaceRect = this.surface.getBoundingClientRect();
        if (!rect.width || !surfaceRect.width) {
            if (this.speechBlockBox) this.speechBlockBox.style.display = 'none';
            return;
        }
        if (!this.speechBlockBox) {
            this.speechBlockBox = this.surface.ownerDocument.createElement('div');
            this.speechBlockBox.className = 'pdf-tts-block-box';
            this.speechBlockBox.setAttribute('aria-hidden', 'true');
            this.speechBlockBox.dataset.readerUi = '';
            this.surface.appendChild(this.speechBlockBox);
        }
        Object.assign(this.speechBlockBox.style, {
            display: 'block',
            left: `${rect.left - surfaceRect.left - 3}px`,
            top: `${rect.top - surfaceRect.top - 3}px`,
            width: `${rect.width + 6}px`,
            height: `${rect.height + 6}px`
        });
    }

    setSource(source) {
        if (!this.sourceBadge) return;
        const text = () => t(source === 'native' ? 'pdfView.ownText' : 'pdfView.original');
        if (this.sourceBadge.textContent !== text()) live(this.sourceBadge, 'textContent', text);
        if (this.sourceBadge.dataset.source !== (source || '')) this.sourceBadge.dataset.source = source || '';
    }

    setZoom(action) {
        if (!this.page || this.destroyed || !this.layout()) return;
        const next = this.computeZoom(action);
        if (this.sharedZoom) {
            this.onZoom?.(next);
            return;
        }
        // Steps of 10% of the current size, fine enough at any zoom.
        const x = (this.viewport.scrollLeft + this.viewport.clientWidth / 2) / this.scale;
        const y = (this.viewport.scrollTop + this.viewport.clientHeight / 2) / this.scale;
        this.zoom = next;
        this.onZoom?.(next);
        this.layout();
        this.viewport.scrollLeft = next === null || next === 'fill' ? 0 : x * this.scale - this.viewport.clientWidth / 2;
        this.horizontalPosition = this.viewport.scrollLeft;
        // Keep the zoom's center anchor through its ensuing resize, without
        // treating a programmatic offset as a new session pan preference.
        if (this.horizontalOverflow) this.horizontalPan = Math.max(0, Math.min(1,
            this.horizontalPosition / this.horizontalOverflow));
        if (next !== 'fill') this.viewport.scrollTop = next === null ? 0 : y * this.scale - this.viewport.clientHeight / 2;
        this.schedule();
    }

    // "Fill" draws the page as wide as the text page beside or below it (pdf-layout-view.js) and
    // centres the same point of the page (a fraction of its width), so both show the same part
    // at the same size, margins cropped alike. Without a text page: the column's width, own pan.
    follow(width, center) {
        if (this.destroyed || (width === this.followWidth && center === this.followCenter)) return;
        this.followWidth = width;
        this.followCenter = center;
        if (this.zoom !== 'fill') return;
        if (center !== null) this.horizontalPan = 0.5;
        if (!this.layout()) return this.schedule();
        if (center !== null && this.horizontalOverflow) {
            this.viewport.scrollLeft = center * this.surface.offsetWidth - this.viewport.clientWidth / 2;
            this.horizontalPosition = this.viewport.scrollLeft;
            this.horizontalPan = Math.max(0, Math.min(1, this.viewport.scrollLeft / this.horizontalOverflow));
        }
        this.schedule();
    }

    setReadingProgress(fraction) {
        this.viewport.scrollTop = Math.max(0, Math.min(1, fraction)) *
            Math.max(0, this.viewport.scrollHeight - this.viewport.clientHeight);
        this.schedule();
    }

    captureHorizontalPan() {
        if (this.destroyed || this.continuous) return;
        const overflow = Math.max(0, this.viewport.scrollWidth - this.viewport.clientWidth);
        const position = this.viewport.scrollLeft;
        // Geometry changes can clamp scrollLeft before layout runs. Delayed
        // programmatic scroll events likewise must not replace the user's pan.
        if (!overflow || overflow !== this.horizontalOverflow || position === this.horizontalPosition) return;
        this.horizontalPosition = position;
        this.horizontalPan = Math.max(0, Math.min(1, position / overflow));
        this.onHorizontalPan?.(this.horizontalPan);
    }

    layout() {
        this.captureHorizontalPan();
        const narrow = window.innerWidth <= 768;
        const width = this.continuous
            ? Math.max(240, window.innerWidth - (narrow ? 16 : 48))
            : this.viewport.clientWidth;
        // A fitted page leaves no sideways scrollbar: one still shown by the previous zoom does not count.
        const height = this.continuous
            ? Math.max(240, window.innerHeight - (narrow ? 24 : 40))
            : (this.zoom === null ? this.viewport.offsetHeight : this.viewport.clientHeight);
        if (!this.page || !width || !height) return false;
        const fillWidth = this.continuous ? Math.min(width, 1260) : (this.followWidth || width);
        const scale = this.zoom === 'fill' ? fillWidth / this.base.width
            : this.zoom ?? Math.min(width / this.base.width, height / this.base.height);
        const ratio = window.devicePixelRatio || 1;
        const changed = this.scale !== scale || this.ratio !== ratio ||
            this.layoutWidth !== width || this.layoutHeight !== height;
        const prevHeight = this.continuous ? this.surface.offsetHeight : 0;
        const prevBottom = this.continuous ? this.column.getBoundingClientRect().bottom : 0;
        if (this.scale !== scale || this.ratio !== ratio) {
            this.clearTiles();
            this.renderError = false;
            this.scale = scale;
            this.ratio = ratio;
            this.pageViewport = this.page.getViewport({scale: (96 / 72) * scale});
            this.surface.style.width = this.pageViewport.width + 'px';
            this.surface.style.height = this.pageViewport.height + 'px';
            if (this.continuous && !this.suppressScrollAdjust && prevBottom <= 100) {
                const deltaH = this.surface.offsetHeight - prevHeight;
                if (Math.abs(deltaH) > 0.5) window.scrollBy({ top: deltaH, behavior: 'instant' });
            }
        }
        this.positionLinks();
        this.selection?.layout();
        this.positionSpeechBlock();
        const { zoom } = this;
        const zoomLabel = () => Math.round(scale * 100) + '%' +
            (zoom === null ? ' · ' + t('pdfView.fit') : zoom === 'fill' ? ' · ' + t('pdfView.fill') : '');
        if (this.output.textContent !== zoomLabel()) live(this.output, 'textContent', zoomLabel);
        this.minus.disabled = scale <= 0.25;
        this.plus.disabled = scale >= 5;
        this.layoutWidth = width;
        this.layoutHeight = height;
        if (this.continuous) {
            this.horizontalOverflow = 0;
            this.horizontalPosition = 0;
        } else {
            const overflow = Math.max(0, this.viewport.scrollWidth - this.viewport.clientWidth);
            if (changed || overflow !== this.horizontalOverflow) {
                this.horizontalOverflow = overflow;
                this.viewport.scrollLeft = this.horizontalPan * overflow;
                this.horizontalPosition = this.viewport.scrollLeft;
            }
        }
        if (changed) this.onLayout?.();
        return true;
    }

    async loadLinks() {
        const page = this.page;
        try {
            const annotations = await page.getAnnotations({intent: 'display'});
            if (this.destroyed || page !== this.page) return;
            for (const annotation of annotations) {
                if (annotation.subtype !== 'Link' || !Array.isArray(annotation.rect) || annotation.rect.length !== 4) continue;
                const url = safePdfUrl(annotation.url);
                let target = url ? {url} : null;
                if (!target && annotation.dest !== undefined) {
                    try {
                        const pageNumber = await resolvePdfDestPage(this.pdfDocument, annotation.dest);
                        if (pageNumber !== null) target = {page: pageNumber};
                    } catch { /* An unresolved PDF action is left inert. */ }
                }
                if (!target || this.destroyed || page !== this.page) continue;
                const anchor = document.createElement('a');
                anchor.className = 'pdf-original-link';
                live(anchor, 'aria-label', () => annotation.contents || annotation.title || t('pdfView.link'));
                if (target.page !== undefined) {
                    anchor.dataset.pdfPage = String(target.page);
                    anchor.href = pageHref(target.page, window.location.href);
                    if (this.onNavigate) anchor.addEventListener('click', event => {
                        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                        event.preventDefault();
                        this.onNavigate(target.page, event);
                    });
                } else {
                    anchor.href = target.url;
                    anchor.target = '_blank';
                    anchor.rel = 'noopener noreferrer';
                }
                this.linkLayer.appendChild(anchor);
                this.links.push({anchor, rect: annotation.rect});
            }
            this.positionLinks();
        } catch { /* The source remains readable when annotation metadata is malformed. */ }
    }

    positionLinks() {
        if (!this.pageViewport) return;
        for (const {anchor, rect} of this.links) {
            const { x0, y0, x1, y1 } = transformRect(rect, this.pageViewport.transform);
            Object.assign(anchor.style, {
                left: x0 + 'px', top: y0 + 'px', width: (x1 - x0) + 'px', height: (y1 - y0) + 'px'
            });
        }
    }

    renderVisible() {
        if (this.destroyed || !this.column.isConnected || !this.layout()) return;
        const rect = this.viewport.getBoundingClientRect();
        const surfaceRect = this.surface.getBoundingClientRect();
        const pad = this.continuous ? 160 : 0;
        const left = Math.max(rect.left, -pad);
        const top = Math.max(rect.top, -pad);
        const right = Math.min(rect.left + this.viewport.clientWidth, innerWidth + pad);
        const bottom = Math.min(rect.top + this.viewport.clientHeight, innerHeight + pad);
        const visible = right > left && bottom > top;
        // A tile is never larger than 1024 x 1024 physical pixels, including DPR.
        const size = 1024 / this.ratio;
        const wanted = new Set();
        if (visible) {
            const x0 = Math.max(0, Math.floor((left - surfaceRect.left) / size));
            const y0 = Math.max(0, Math.floor((top - surfaceRect.top) / size));
            const x1 = Math.min(Math.ceil(this.pageViewport.width / size) - 1, Math.floor((right - surfaceRect.left) / size));
            const y1 = Math.min(Math.ceil(this.pageViewport.height / size) - 1, Math.floor((bottom - surfaceRect.top) / size));
            for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) wanted.add(x + ':' + y);
        }
        for (const [key, tile] of this.tiles) {
            if (!wanted.has(key)) {
                this.releaseTile(tile);
                this.tiles.delete(key);
            }
        }
        for (const key of wanted) {
            if (this.tiles.has(key)) continue;
            const [x, y] = key.split(':').map(Number);
            this.renderTile(key, x * size, y * size, size);
        }
    }

    renderTile(key, x, y, size) {
        const width = Math.min(size, this.pageViewport.width - x);
        const height = Math.min(size, this.pageViewport.height - y);
        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-original-tile';
        canvas.setAttribute('aria-hidden', 'true');
        canvas.width = Math.min(1024, Math.ceil(width * this.ratio));
        canvas.height = Math.min(1024, Math.ceil(height * this.ratio));
        Object.assign(canvas.style, {left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px'});
        this.surface.appendChild(canvas);
        const tile = {canvas, released: false};
        this.tiles.set(key, tile);
        const generation = this.generation;
        try {
            tile.task = this.page.render({
                canvasContext: canvas.getContext('2d', {alpha: false}),
                viewport: this.pageViewport,
                transform: [this.ratio, 0, 0, this.ratio, -x * this.ratio, -y * this.ratio],
                background: 'rgb(255, 255, 255)'
            });
            tile.task.promise.then(() => {
                if (!this.destroyed && !tile.released && !this.renderError && generation === this.generation) this.status.textContent = '';
            }).catch(error => {
                if (!this.destroyed && !tile.released && error.name !== 'RenderingCancelledException') this.showError(error);
            }).finally(() => {
                tile.settled = true;
                if (tile.released) canvas.width = canvas.height = 0;
            });
        } catch (error) {
            tile.settled = true;
            this.showError(error);
        }
    }

    showError(error) {
        this.renderError = true;
        console.error('Orijinal PDF çizilemedi:', error);
        live(this.status, 'textContent', () => t('pdfView.drawFailed', { error: error.message }));
    }

    releaseTile(tile) {
        tile.released = true;
        tile.task?.cancel();
        tile.canvas.remove();
        if (tile.settled || !tile.task) tile.canvas.width = tile.canvas.height = 0;
    }

    clearTiles() {
        this.generation++;
        for (const tile of this.tiles.values()) this.releaseTile(tile);
        this.tiles.clear();
    }

    destroy() {
        this.captureHorizontalPan();
        this.destroyed = true;
        cancelAnimationFrame(this.frame);
        this.clearTiles();
        this.speechBlock = null;
        this.speechBlockBox?.remove();
        this.speechBlockBox = null;
        this.selection?.destroy();
        this.resizeObserver.disconnect();
        this.viewport.removeEventListener('scroll', this.scroll);
        window.removeEventListener('scroll', this.schedule, true);
        window.removeEventListener('resize', this.schedule);
        try { this.page?.cleanup?.(); } catch {}
        this.page = null;
    }
}

if (typeof window !== 'undefined') window.PdfPageViewer = PdfPageViewer;
