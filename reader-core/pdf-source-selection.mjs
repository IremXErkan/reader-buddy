import { nativeBlocks, isReaderTextLayer, readerStructure, inReadingOrder } from './pdf-layout-core.mjs';
import { nativeTextContent } from './pdf-fonts.mjs';
import { detectNativePaginationItems } from './pdf-pagination.mjs';

// Browser-native selection in a closed shadow root for split views, or a readable
// light-DOM text layer grouped into native layout blocks for "original-only" view.
// (The PDF.js text layer's rules are also the browser extension's, over a PDF it draws: extension/pdf-page.js.)
export const styleText = `
:host { position: absolute; inset: 0; z-index: 1; cursor: text; }
.textLayer { position: absolute; inset: 0; overflow: clip; line-height: 1;
    text-align: initial; transform-origin: 0 0; color-scheme: only light;
    forced-color-adjust: none; text-size-adjust: none; user-select: text;
    --min-font-size: 1;
    --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
    --min-font-size-inv: calc(1 / var(--min-font-size)); }
.textLayer span, .textLayer br { color: transparent; position: absolute;
    white-space: pre; cursor: text; transform-origin: 0 0; }
.textLayer > :not(.markedContent), .markedContent span:not(.markedContent) {
    z-index: 1; font-size: calc(var(--text-scale-factor) * var(--font-height));
    --scale-x: 1; --rotate: 0deg;
    transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv)); }
.markedContent { display: contents; }
::selection { background: rgba(45, 118, 230, .3); color: transparent; }
`;

// The text layer's runs, in their layout blocks (by where each run's middle stands), in the blocks' reading order;
// a run in no block reads after them. A line's end (<br>) goes with its run.
export function groupSourceBlocks(layer, runs, blocks, pageRect, viewport = null) {
    const document = layer.ownerDocument;
    const boxes = blocks.filter(block => block.bbox).map(block => ({ bbox: block.bbox, runs: [] }));
    const rest = [];
    const hasRect = Boolean(pageRect && pageRect.width > 0 && pageRect.height > 0);
    for (const run of runs) {
        let x = 0;
        let y = 0;
        if (hasRect) {
            const rect = run.getBoundingClientRect();
            x = rect.left + rect.width / 2 - pageRect.left;
            y = rect.top + rect.height / 2 - pageRect.top;
        } else if (viewport) {
            const leftPct = parseFloat(run.style.left);
            const topPct = parseFloat(run.style.top);
            const fontH = parseFloat(run.style.getPropertyValue('--font-height')) || 0;
            x = Number.isFinite(leftPct) ? (leftPct / 100) * viewport.width : 0;
            y = Number.isFinite(topPct) ? (topPct / 100) * viewport.height + fontH * viewport.scale * 0.5 : 0;
        }
        const box = boxes.find(({ bbox }) => x >= bbox.x0 - 2 && x <= bbox.x1 + 2 && y >= bbox.y0 - 2 && y <= bbox.y1 + 2);
        (box ? box.runs : rest).push(run);
    }
    for (const list of [...boxes.map(box => box.runs), rest]) {
        if (!list.length) continue;
        const block = document.createElement('div');
        // PDF.js's own wrapper (markedContent): its runs keep their size and width rules.
        block.className = 'markedContent reader-pdf-block';
        for (const run of list) {
            const end = run.nextSibling?.nodeName === 'BR' ? run.nextSibling : null;
            block.append(run);
            if (end) block.append(end);
        }
        layer.append(block);
    }
}

export class PdfSourceSelection {
    constructor(viewer, { readable = false } = {}) {
        this.viewer = viewer;
        this.document = viewer.surface.ownerDocument;
        this.readable = Boolean(readable);
        this.rawContent = null;
        this.nativeContent = null;
        this.content = null;
        this.furnitureContent = null;
        this.furnitureTextLayer = null;
        this.renderGeneration = 0;
        this.mount();
        this.keyDown = event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
                event.preventDefault();
                event.stopPropagation();
                const range = this.document.createRange();
                range.selectNodeContents(this.layer);
                const selection = this.document.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
            }
        };
        viewer.viewport.addEventListener('keydown', this.keyDown);
        // Do not intercept pointer, contextmenu or copy: Chromium/Edge own the
        // actual selection and their normal right-click Copy action.
        this.ready = this.loadAndRender();
    }

    mount() {
        this.host?.remove();
        this.host = this.document.createElement('div');
        this.host.className = 'pdf-source-text';
        this.layer = this.document.createElement('div');
        this.layer.className = 'textLayer';
        if (this.readable) {
            this.shadow = null;
            this.host.append(this.layer);
        } else {
            this.host.setAttribute('aria-hidden', 'true');
            this.host.setAttribute('data-tts-ignore', 'true');
            this.shadow = this.host.attachShadow({ mode: 'closed' });
            const style = this.document.createElement('style');
            style.textContent = styleText;
            this.shadow.append(style, this.layer);
        }
        this.viewer.surface.append(this.host);
    }

    setReadable(next) {
        if (this.destroyed) return Promise.resolve(false);
        const readable = Boolean(next);
        if (readable === this.readable) return this.ready;
        this.readable = readable;
        this.textLayer?.cancel();
        this.textLayer = null;
        this.furnitureTextLayer?.cancel();
        this.furnitureTextLayer = null;
        this.rendered = false;
        this.layoutViewport = null;
        this.mount();
        this.ready = this.loadAndRender();
        return this.ready;
    }

    async loadAndRender() {
        const generation = ++this.renderGeneration;
        this.textLayer?.cancel();
        this.textLayer = null;
        this.furnitureTextLayer?.cancel();
        this.furnitureTextLayer = null;
        this.rendered = false;
        this.layoutViewport = null;
        this.layer.replaceChildren();
        try {
            if (this.readable) {
                if (!this.nativeContent) {
                    const content = await nativeTextContent(this.viewer.page);
                    // A reader text layer reads in its own (layout model's) order, not the order its text was drawn.
                    if (this.viewer.pdfDocument) inReadingOrder(content, await readerStructure(this.viewer.page, this.viewer.pdfDocument));
                    this.nativeContent = content;
                }
                if (this.destroyed || generation !== this.renderGeneration) return false;
                let paginationItems = null;
                if (this.viewer.pdfDocument?.numPages >= 2 && !(await isReaderTextLayer(this.viewer.pdfDocument))) {
                    paginationItems = await detectNativePaginationItems(this.viewer.page, this.viewer.pdfDocument, this.nativeContent);
                    if (this.destroyed || generation !== this.renderGeneration) return false;
                }
                const isFurniture = item => Boolean(item.artifact || item.ruby || paginationItems?.has(item));
                const bodyItems = this.nativeContent.items.filter(item => !isFurniture(item));
                const furnitureItems = this.nativeContent.items.filter(item =>
                    isFurniture(item) && !/^[↩↪←→]$/u.test((item.str || '').trim()));
                this.content = { ...this.nativeContent, items: bodyItems };
                this.furnitureContent = furnitureItems.length ? { ...this.nativeContent, items: furnitureItems } : null;
            } else {
                if (!this.rawContent) this.rawContent = await this.viewer.page.getTextContent();
                if (this.destroyed || generation !== this.renderGeneration) return false;
                this.content = this.rawContent;
                this.furnitureContent = null;
            }
            await this.renderNative(generation);
            return !this.destroyed && generation === this.renderGeneration;
        } catch (error) {
            if (!this.destroyed && generation === this.renderGeneration) this.viewer.showError(error);
            return false;
        }
    }

    async renderNative(generation = this.renderGeneration) {
        this.textLayer?.cancel();
        this.textLayer = null;
        this.furnitureTextLayer?.cancel();
        this.furnitureTextLayer = null;
        this.layer.replaceChildren();
        const hasText = content => Boolean(content && content.items.some(item => typeof item.str === 'string' && item.str.trim()));
        const hasBody = hasText(this.content);
        const hasFurniture = this.readable && hasText(this.furnitureContent);
        if (!hasBody && !hasFurniture) {
            this.viewer.surface.setAttribute('data-pdf-selectable', 'false');
            return;
        }
        this.viewer.layout();
        this.layout();
        const viewport = this.viewer.pageViewport || this.viewer.base;
        const TextLayer = this.document.defaultView.pdfjsLib.TextLayer;
        this.rendered = false;
        this.layoutViewport = null;
        try {
            let task = null;
            if (hasBody) {
                task = new TextLayer({ textContentSource: this.content, container: this.layer, viewport });
                this.textLayer = task;
                await task.render();
                if (this.destroyed || this.textLayer !== task || generation !== this.renderGeneration) return;
                if (this.readable) {
                    for (const run of task.textDivs) {
                        if (run.style.fontFamily) run.style.setProperty('font-family', run.style.fontFamily, 'important');
                    }
                }
            }
            let furnitureTask = null, furnitureTemp = null;
            if (hasFurniture) {
                furnitureTemp = this.document.createElement('div');
                furnitureTemp.className = 'markedContent';
                this.layer.append(furnitureTemp);
                furnitureTask = new TextLayer({ textContentSource: this.furnitureContent, container: furnitureTemp, viewport });
                this.furnitureTextLayer = furnitureTask;
                await furnitureTask.render();
                if (this.destroyed || this.furnitureTextLayer !== furnitureTask || generation !== this.renderGeneration) return;
                for (const run of furnitureTask.textDivs) {
                    if (run.style.fontFamily) run.style.setProperty('font-family', run.style.fontFamily, 'important');
                }
            }
            this.rendered = true;
            this.layout();
            if (this.readable && task) {
                const groupViewport = this.viewer.pageViewport || this.viewer.base;
                const blocks = nativeBlocks(this.content, groupViewport);
                const pageRect = this.viewer.surface.getBoundingClientRect();
                groupSourceBlocks(this.layer, task.textDivs, blocks, pageRect, groupViewport);
            }
            if (furnitureTask && furnitureTemp) {
                // Group running heads / page numbers / ruby into horizontal bands sized to their own rows so every word
                // is selectable in original-only mode while aria-hidden + sideways overflow keep TTS & Edge Read Aloud out.
                const pagePtH = viewport.height / (viewport.scale || 1) || 1;
                const runs = furnitureTask.textDivs.map(span => {
                    const top = parseFloat(span.style.top) || 0;
                    const left = parseFloat(span.style.left) || 0;
                    const fontH = parseFloat(span.style.getPropertyValue('--font-height')) || 12;
                    const h = (fontH / pagePtH) * 100;
                    return { span, top, bottom: top + h, left };
                }).sort((a, b) => a.top - b.top || a.left - b.left);
                const bands = [];
                for (const r of runs) {
                    const band = bands.find(b => Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top) >= 0.25 * Math.min(b.bottom - b.top, r.bottom - r.top));
                    if (band) {
                        band.top = Math.min(band.top, r.top);
                        band.bottom = Math.max(band.bottom, r.bottom);
                        band.runs.push(r);
                    } else {
                        bands.push({ top: r.top, bottom: r.bottom, runs: [r] });
                    }
                }
                const firstBody = this.layer.querySelector('.reader-pdf-block');
                for (const band of bands) {
                    const pad = 0.4;
                    const bTop = Math.max(0, band.top - pad);
                    const bBottom = Math.min(100, band.bottom + pad);
                    const bH = Math.max(0.5, bBottom - bTop);
                    const box = this.document.createElement('div');
                    box.className = 'markedContent pdf-source-furniture';
                    box.setAttribute('aria-hidden', 'true');
                    box.style.top = `${bTop.toFixed(4)}%`;
                    box.style.height = `${bH.toFixed(4)}%`;
                    const overflow = this.document.createElement('div');
                    overflow.className = 'pdf-placed-overflow';
                    box.append(overflow);
                    band.runs.sort((a, b) => a.left - b.left);
                    for (const { span, top } of band.runs) {
                        const end = span.nextSibling?.nodeName === 'BR' ? span.nextSibling : null;
                        span.style.top = `${(((top - bTop) / bH) * 100).toFixed(4)}%`;
                        box.append(span);
                        if (end) box.append(end);
                    }
                    if (bTop < 50 && firstBody) this.layer.insertBefore(box, firstBody);
                    else this.layer.append(box);
                }
                furnitureTemp.remove();
            }
            this.viewer.surface.setAttribute('data-pdf-selectable', 'true');
        } catch (error) {
            if (!this.destroyed && generation === this.renderGeneration) this.viewer.showError(error);
        }
    }

    layout() {
        if (this.destroyed) return;
        const viewport = this.viewer.pageViewport || this.viewer.base;
        if (this.layoutViewport === viewport) return;
        this.layoutViewport = viewport;
        this.layer.style.setProperty('--total-scale-factor', viewport.scale);
        this.layer.style.setProperty('--scale-round-x', '1px');
        this.layer.style.setProperty('--scale-round-y', '1px');
        if (this.rendered) {
            this.textLayer?.update({ viewport });
            this.furnitureTextLayer?.update({ viewport });
        }
    }

    destroy() {
        this.destroyed = true;
        this.renderGeneration++;
        this.textLayer?.cancel();
        this.furnitureTextLayer?.cancel();
        this.viewer.viewport.removeEventListener('keydown', this.keyDown);
        this.host?.remove();
        this.content = null;
        this.furnitureContent = null;
        this.rawContent = null;
        this.nativeContent = null;
    }
}
