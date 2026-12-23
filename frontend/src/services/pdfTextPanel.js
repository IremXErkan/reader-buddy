// PDF page text & text-layer OCR panel controller for Local and VPS.
import { createPdfPage } from '/reader-core/pdf-layout-view.js';
import { positionNativeBlocks, renderNativePdfBlocks } from '/reader-core/pdf-reader.js';
import { createMathRenderer, installMathCopy } from '/reader-core/pdf-math.js';
import { getLocale, live, onLocaleChange, t } from '/frontend/src/i18n/index.js';
import { tierTitle, languageName, pageRanges, textLayerJobLabel } from '/reader-core/text-layer-meta.mjs';
import { readJson } from './api.js';

const PDF_PIPELINE_VERSION = 15;

function wait(signal, milliseconds = 2000) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const aborted = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', aborted);
            resolve();
        }, milliseconds);
        signal.addEventListener('abort', aborted, { once: true });
    });
}

export function createServerPdfText(reader, { request, assetUrl, authToken }) {
    const byId = id => document.getElementById(id);
    const setting = byId('pdf-text-setting');
    const description = byId('pdf-text-description');
    const currentStatus = byId('pdf-text-current-status');
    const panel = byId('text-layer-panel');
    const form = byId('text-layer-form');
    const tierSelect = byId('text-layer-tier');
    const languageSelect = byId('text-layer-language');
    const placeLabel = byId('text-layer-place-label');
    const placeSelect = byId('text-layer-place');
    const scope = byId('text-layer-scope');
    const range = byId('text-layer-range');
    const fromInput = byId('text-layer-from');
    const toInput = byId('text-layer-to');
    const submit = byId('text-layer-submit');
    const status = byId('text-layer-status');
    const jobList = byId('text-layer-jobs');
    const openButton = byId('text-layer-open');
    const clearButton = byId('text-layer-clear');
    const content = reader.content;

    let book = null;
    let metadata = null;
    let state = null;
    let trackAbort = null;
    const pageUrl = (bookId, path = '') => '/api/books/' + encodeURIComponent(bookId) + path;
    const currentSection = () => content.querySelector(`.pdf-page[data-page-index="${reader.page}"]`);
    const isEdition = () => book?.editionKind === 'text-layer';
    // A text-layer PDF has text to show from its first finished page on, however little the file's own check finds.
    const isTextless = () => metadata.textLayer === 'scanned' && !isEdition();
    const running = () => (state?.jobs || []).some(job => job.status === 'pending' || job.status === 'processing');
    const textLayer = () => (isEdition() ? (state?.edition?.textLayer || book.textLayer || null) : null);

    function setCurrentStatus(next, text) {
        currentStatus.dataset.state = next;
        currentStatus.textContent = text;
    }

    function showDescription() {
        if (!metadata) return;
        const layer = textLayer();
        if (layer) {
            const verified = layer.words ? Math.round(100 * (layer.words - layer.unverifiedWords) / layer.words) : 100;
            const languages = (layer.languages || []).map(entry => languageName(entry.code)).join(', ');
            description.textContent = t(languages ? 'pdfPanel.madeLanguages' : 'pdfPanel.made', {
                pages: layer.pages, total: layer.totalPages, tier: tierTitle(layer.tier), languages
            }) + ' ' + (layer.unverifiedWords ? t('pdfPanel.verifiedPart', { verified, unverified: layer.unverifiedWords }) : t('pdfPanel.verifiedAll'));
        } else {
            description.textContent = t(metadata.textLayer === 'native' ? 'pdfPanel.native' : 'pdfPanel.scanned');
        }
        updateCurrentPageStatus();
    }

    function updateCurrentPageStatus() {
        if (!reader.isPdf || !metadata) return;
        const section = currentSection();
        const quality = textLayer()?.pageQuality?.find(entry => entry.page === reader.page);
        const hasText = section?.dataset.hasText;
        const page = reader.page;
        if (quality) {
            const key = (quality.unverifiedWords ? 'pageUnverified' : 'pageVerified') + (quality.language ? 'Language' : '');
            setCurrentStatus(quality.unverifiedWords ? 'warning' : 'ready', t('pdfPanel.' + key, {
                page, tier: tierTitle(quality.tier), language: quality.language ? languageName(quality.language) : '',
                unverified: quality.unverifiedWords, words: quality.words
            }));
        } else if (hasText === 'false') {
            setCurrentStatus('', t('pdfPanel.pageNoText', { page }));
        } else {
            setCurrentStatus('', t(hasText ? 'pdfPanel.pageNative' : 'common.page', { page }));
        }
    }

    function renderState() {
        const jobs = state?.jobs || [];
        jobList.replaceChildren(...jobs.slice().reverse().map(job => {
            const item = document.createElement('li');
            item.dataset.status = job.status;
            const label = document.createElement('span');
            label.textContent = textLayerJobLabel(job);
            item.appendChild(label);
            if (job.status !== 'completed') {
                const action = document.createElement('button');
                action.type = 'button';
                const unfinished = job.status === 'pending' || job.status === 'processing';
                action.textContent = t(unfinished ? 'pdfPanel.cancelJob' : 'pdfPanel.removeJob');
                action.setAttribute('aria-label', t(unfinished ? 'pdfPanel.cancelPages' : 'pdfPanel.removePages', { pages: pageRanges(job.pages) }));
                action.addEventListener('click', () => void cancelJob(job));
                item.appendChild(action);
            }
            return item;
        }));
        const edition = state?.edition;
        openButton.hidden = isEdition() || !edition;
        openButton.textContent = t('settings.openTextLayer');
        clearButton.hidden = !edition && !jobs.length;
        const capabilities = state?.capabilities;
        placeLabel.hidden = capabilities?.mode !== 'vps';
        if (capabilities) {
            for (const option of tierSelect.options) option.disabled = !capabilities.places[option.value]?.length;
            const codes = [getLocale(), ...(capabilities.languages || []).map(entry => entry.code)].join(',');
            if (languageSelect.dataset.codes !== codes) {
                const chosen = languageSelect.value;
                languageSelect.replaceChildren(new Option(t('settings.autoDetect'), 'auto'),
                    ...(capabilities.languages || []).map(entry => new Option(`${languageName(entry.code)} (${entry.code})`, entry.code)));
                languageSelect.value = [...languageSelect.options].some(option => option.value === chosen) ? chosen : 'auto';
                languageSelect.dataset.codes = codes;
            }
            if (tierSelect.selectedOptions[0]?.disabled) {
                const usable = [...tierSelect.options].find(option => !option.disabled);
                if (usable) tierSelect.value = usable.value;
            }
            submit.disabled = ![...tierSelect.options].some(option => !option.disabled);
            if (submit.disabled) live(status, 'textContent', () => t('pdfPanel.notInstalled'));
        }
        showPlaces();
        showDescription();
    }

    async function track() {
        trackAbort?.abort();
        const controller = new AbortController();
        trackAbort = controller;
        const token = reader.session;
        const signal = controller.signal;
        const sourceId = isEdition() ? book.editionOf : book.id;
        let updatedAt = state?.edition?.textLayer?.updatedAt || (isEdition() && book.textLayer?.updatedAt) || 0;
        try {
            for (;;) {
                const next = await readJson(await request(pageUrl(sourceId, '/text-layer'), { signal, cache: 'no-store' }), t('pdfPanel.statusFailed'));
                signal.throwIfAborted();
                if (token !== reader.session) return;
                state = next;
                renderState();
                const changed = (next.edition?.textLayer?.updatedAt || 0) !== updatedAt;
                updatedAt = next.edition?.textLayer?.updatedAt || 0;
                if (changed && next.edition) {
                    if (isEdition()) {
                        await reader.reloadDocument();
                        signal.throwIfAborted();
                        rehydratePages();
                    } else {
                        live(status, 'textContent', () => t('pdfPanel.ready'));
                    }
                }
                if (!running()) return;
                await wait(signal);
            }
        } catch (error) {
            if (!signal.aborted && token === reader.session) status.textContent = error.message;
        }
    }

    async function cancelJob(job) {
        const sourceId = isEdition() ? book.editionOf : book.id;
        try {
            const result = await readJson(await request(pageUrl(sourceId, '/text-layer/jobs/' + encodeURIComponent(job.id)), { method: 'DELETE' }), t('pdfPanel.cancelFailed'));
            state = { ...state, jobs: result.jobs };
            renderState();
            status.textContent = job.status === 'pending' || job.status === 'processing'
                ? t('pdfPanel.cancelled', { pages: pageRanges(job.pages) }) : '';
        } catch (error) {
            status.textContent = error.message;
        }
    }

    scope.addEventListener('change', () => { range.hidden = scope.value !== 'range'; });
    function showPlaces() {
        const capabilities = state?.capabilities;
        if (!capabilities) return;
        const places = capabilities.places[tierSelect.value] || [];
        for (const option of placeSelect.options) option.disabled = !places.includes(option.value);
        if (!places.includes(placeSelect.value)) placeSelect.value = places.includes('vps') ? 'vps' : '';
        placeSelect.disabled = capabilities.mode !== 'vps' || places.length === 0;
        submit.disabled = !places.length || (capabilities.mode === 'vps' && !placeSelect.value);
    }
    tierSelect.addEventListener('change', showPlaces);
    placeSelect.addEventListener('change', showPlaces);
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!reader.isPdf || !book || submit.disabled) return;
        const token = reader.session;
        const signal = reader.signal;
        let pages = 'all';
        if (scope.value === 'current') pages = String(reader.page);
        else if (scope.value === 'range') {
            const from = Number(fromInput.value);
            const to = Number(toInput.value);
            if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to > reader.pageCount) {
                status.textContent = t('pdfPanel.badRange', { total: reader.pageCount });
                return;
            }
            pages = `${from}-${to}`;
        }
        const sourceId = isEdition() ? book.editionOf : book.id;
        submit.disabled = true;
        try {
            const result = await readJson(await request(pageUrl(sourceId, '/text-layer'), {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
                body: JSON.stringify({
                    tier: tierSelect.value,
                    place: placeSelect.disabled ? undefined : placeSelect.value,
                    pages,
                    language: languageSelect.disabled ? undefined : languageSelect.value
                })
            }), t('pdfPanel.startFailed'));
            if (token !== reader.session) return;
            state = { ...state, jobs: result.jobs, edition: result.edition };
            status.textContent = result.job
                ? t('pdfPanel.queued', { pages: pageRanges(result.job.pages) }) +
                    (result.skippedPages ? ' ' + t('pdfPanel.skipped', { count: result.skippedPages }) : '')
                : t('pdfPanel.selectionReady');
            renderState();
            void track();
        } catch (error) {
            if (!signal.aborted && token === reader.session) status.textContent = error.message;
        } finally {
            if (token === reader.session) showPlaces();
        }
    });
    openButton.addEventListener('click', () => {
        if (state?.edition) void reader.openEdition(state.edition);
    });
    clearButton.addEventListener('click', async () => {
        if (!book || !confirm(t('pdfPanel.clearConfirm'))) return;
        const sourceId = isEdition() ? book.editionOf : book.id;
        const reading = isEdition();
        try {
            state = await readJson(await request(pageUrl(sourceId, '/text-layer'), { method: 'DELETE' }), t('pdfPanel.clearFailed'));
            renderState();
            status.textContent = t('pdfPanel.cleared');
            // The deleted text-layer PDF must not open in the source's place any more.
            for (let i = reader.library.length - 1; i >= 0; i--) if (reader.library[i].editionOf === sourceId) reader.library.splice(i, 1);
            const source = reader.library.find(item => item.id === sourceId);
            if (reading && source) void reader.openEdition(source);
        } catch (error) {
            status.textContent = error.message;
        }
    });

    onLocaleChange(() => {
        if (book && reader.isPdf) renderState();
    });

    const makeMath = createMathRenderer(document);
    installMathCopy(content, () => reader.isPdf);

    function makePageText(result, assetToken) {
        const text = renderNativePdfBlocks(result.blocks, document, {
            onNavigate: page => reader.followPage(page), assetUrl: url => assetUrl(url, assetToken), renderMath: makeMath
        });
        if (!text.children.length) {
            const notice = document.createElement('div');
            notice.className = 'pdf-empty-text';
            live(notice, 'textContent', () => t('pdfPanel.emptyPage'));
            text.appendChild(notice);
        }
        return text;
    }

    function rehydratePages() {
        for (const section of reader.states.keys()) void hydratePage(section);
    }

    async function hydratePage(section) {
        const pageState = reader.states.get(section);
        if (!pageState || !section.isConnected || !metadata) return;
        pageState.abort?.abort();
        const controller = new AbortController();
        pageState.abort = controller;
        const signal = controller.signal;
        const pageNumber = Number(section.dataset.pageIndex);
        const text = section.querySelector('.pdf-page-text');
        const token = reader.session;
        // Beside the original alone, a PDF without text needs no text page: it would be cut from the source for nothing.
        pageState.textSkipped = isTextless() && reader.originalOnly;
        if (pageState.textSkipped) {
            section.dataset.textSource = '';
            section.dataset.hasText = 'false';
            reader.layout.sync(section, pageState);
            updateCurrentPageStatus();
            return;
        }
        const isCurrent = () => Number(section.dataset.pageIndex) === reader.page;
        if (isCurrent()) setCurrentStatus('loading', t('pdfPanel.pageReading', { page: pageNumber }));
        text.setAttribute('aria-busy', 'true');
        try {
            const result = await readJson(await request(pageUrl(reader.bookId, '/pdf/pages/' + pageNumber), { signal }), t('pdfPanel.textFailed'));
            signal.throwIfAborted();
            if (token !== reader.session || reader.states.get(section) !== pageState || !section.isConnected) return;
            if (result.pipelineVersion !== PDF_PIPELINE_VERSION) {
                throw new Error(t('pdfPanel.incompatible', { version: PDF_PIPELINE_VERSION }));
            }
            const pageText = makePageText(result, await authToken());
            signal.throwIfAborted();
            const anchor = reader.captureAnchor();
            text.replaceChildren(...pageText.childNodes);
            positionNativeBlocks(text, result);
            text.style.removeProperty('min-height');
            live(text, 'aria-label', () => t('pdfPanel.textAria'));
            const hasText = result.blocks.some(block => block.type !== 'image');
            section.dataset.textSource = hasText ? 'native' : '';
            section.dataset.hasText = String(hasText);
            reader.layout.sync(section, pageState);
            if (isCurrent()) updateCurrentPageStatus();
            if (!reader.navigating && !reader.layout.isDragging) reader.restoreAnchor(anchor);
        } catch (error) {
            if (signal.aborted || token !== reader.session || !section.isConnected) return;
            console.error('PDF metni hazırlanamadı:', error);
            if (isCurrent()) setCurrentStatus('error', t('pdfPanel.pageFailed', { page: pageNumber, error: error.message }));
        } finally {
            if (pageState.abort === controller && section.isConnected) text.setAttribute('aria-busy', 'false');
        }
    }

    return {
        async open(openedBook) {
            const token = reader.session;
            const signal = reader.signal;
            const next = await readJson(await request(pageUrl(openedBook.id, '/pdf'), { signal }), t('pdfPanel.kindFailed'));
            signal.throwIfAborted();
            if (token !== reader.session) return;
            book = openedBook;
            metadata = next;
            state = null;
            setting.hidden = false;
            panel.hidden = false;
            status.textContent = '';
            jobList.replaceChildren();
            scope.value = isTextless() ? 'all' : 'current';
            range.hidden = true;
            fromInput.max = toInput.max = metadata.totalPages;
            fromInput.value = String(reader.page || 1);
            toInput.value = String(metadata.totalPages);
            showDescription();
            void track();
            return { textless: isTextless() };
        },
        createSection: pageNumber => createPdfPage(pageNumber),
        async pageText(pageNumber) {
            if (!metadata || !reader.isPdf || pageNumber < 1 || pageNumber > reader.pageCount) return null;
            const result = await readJson(await request(pageUrl(reader.bookId, '/pdf/pages/' + pageNumber), { signal: reader.signal }), t('pdfPanel.textFailed'));
            return result.pipelineVersion === PDF_PIPELINE_VERSION ? makePageText(result, await authToken()) : null;
        },
        mount: (section, pageState) => hydratePage(section),
        dispose: (_section, pageState) => pageState.abort?.abort(),
        pageChanged: () => updateCurrentPageStatus(),
        layoutChanged() {
            for (const [section, pageState] of reader.states) if (pageState.textSkipped) void hydratePage(section);
        },
        release() {
            trackAbort?.abort();
            panel.hidden = true;
            panel.open = false;
            setting.hidden = true;
            book = metadata = state = null;
            status.textContent = '';
            jobList.replaceChildren();
            submit.disabled = false;
        }
    };
}
