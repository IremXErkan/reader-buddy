// The "Metin" button on a PDF's library card (platform.textLayer, Local/VPS): its text-layer PDF and EPUB, and making the
// text of all its pages in the queue; a running job's progress shows on the button.
import { bookErrorMessage } from './book-resources.js';
import { live, t } from '../frontend/src/i18n/index.js';
import { TIERS, tierTitle, textLayerJobLabel } from './text-layer-meta.mjs';

/** library(): the library list as it is now (the reader replaces it). */
export function createTextMenu({ platform, library, openBook, showLoading, hideLoading }) {
    let openCardMenu = null;
    let menuRefreshTimer = null;
    function closeCardMenu() {
        clearTimeout(menuRefreshTimer);
        menuRefreshTimer = null;
        if (!openCardMenu) return;
        openCardMenu.menu.hidden = true;
        openCardMenu.toggle.setAttribute('aria-expanded', 'false');
        openCardMenu = null;
    }
    document.addEventListener('click', event => {
        if (openCardMenu && !openCardMenu.menu.contains(event.target) && event.target !== openCardMenu.toggle) closeCardMenu();
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !openCardMenu) return;
        const { toggle } = openCardMenu;
        closeCardMenu();
        toggle.focus();
    });

    const TIER_HINTS = { low: 'hintLow', mid: 'hintMid', high: 'hintHigh' };
    const textLayerWatches = new Map();   // PDF id -> { toggle } while its jobs run
    const isPdfBook = book => typeof book.fileName === 'string' && /\.pdf$/i.test(book.fileName);
    const unfinishedJob = job => job.status === 'pending' || job.status === 'processing';
    const menuNote = text => {
        const note = document.createElement('p');
        note.className = 'book-text-note';
        note.textContent = text;
        return note;
    };
    function menuItem(icon, label, action, { disabled = false, title = '' } = {}) {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        button.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i>`;
        button.append(' ' + label);
        button.disabled = disabled;
        if (title) button.title = title;
        button.addEventListener('click', event => {
            event.stopPropagation();
            closeCardMenu();
            void action();
        });
        return button;
    }
    function textLayerControls(book) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'book-text-toggle';
        toggle.textContent = t('textLayer.menu');
        toggle.title = t('textLayer.menuTitle');
        toggle.setAttribute('aria-label', t('textLayer.menuNamed', { title: book.title }));
        toggle.setAttribute('aria-haspopup', 'menu');
        toggle.setAttribute('aria-expanded', 'false');
        const menu = document.createElement('div');
        menu.className = 'book-text-menu';
        menu.setAttribute('role', 'menu');
        menu.hidden = true;
        menu.addEventListener('click', event => event.stopPropagation());
        toggle.addEventListener('click', event => {
            event.stopPropagation();
            const wasOpen = openCardMenu?.menu === menu;
            closeCardMenu();
            if (wasOpen) return;
            menu.hidden = false;
            toggle.setAttribute('aria-expanded', 'true');
            openCardMenu = { menu, toggle };
            void renderTextLayerMenu(menu, book, toggle);
        });
        if (textLayerWatches.has(book.id)) watchTextLayer(book, toggle);
        return [toggle, menu];
    }

    async function renderTextLayerMenu(menu, book, toggle) {
        if (!menu.childElementCount) menu.replaceChildren(menuNote(t('textLayer.stateLoading')));
        let state;
        try { state = await platform.textLayer.status(book); }
        catch (error) {
            menu.replaceChildren(menuNote(t('textLayer.stateFailed', { error: bookErrorMessage(error) })));
            return;
        }
        if (menu.hidden) return;
        const { jobs = [], edition, capabilities, source } = state;
        const parts = [];
        if (edition) {
            const layer = edition.textLayer || {};
            const verified = layer.words ? Math.round(100 * (layer.words - layer.unverifiedWords) / layer.words) : 100;
            parts.push(menuNote(t(layer.unverifiedWords ? 'textLayer.madePart' : 'textLayer.madeAll', {
                pages: layer.pages, total: layer.totalPages, tier: tierTitle(layer.tier), verified
            })),
                menuItem('fa-book-open', t('settings.openTextLayer'), () => openTextLayer(edition)),
                menuItem('fa-file-pdf', t('textLayer.openSource'), () => openBook(book.id, { exact: true })),
                menuItem('fa-download', t('textLayer.downloadEdition'), () => downloadTextLayer(book, edition)));
        } else {
            parts.push(menuNote(t(source?.textLayer === 'native' ? 'textLayer.noteNative' : 'textLayer.noteScanned')));
        }
        parts.push(menuItem('fa-book', t('textLayer.openEpub'), () => openEpub(book)),
            menuItem('fa-file-arrow-down', t('textLayer.downloadEpub'), () => downloadEpub(book)),
            menuNote(t(edition ? 'textLayer.epubFromEdition' : 'textLayer.epubFromSource')));
        const running = jobs.filter(unfinishedJob);
        for (const job of running) parts.push(menuNote(textLayerJobLabel(job)));
        if (running.length) watchTextLayer(book, toggle);
        const failed = jobs.filter(job => job.status === 'failed').at(-1);
        if (failed) parts.push(menuNote(textLayerJobLabel(failed)));
        parts.push(menuNote(t('textLayer.makeAll')));
        for (const tier of TIERS) {
            const hint = t('textLayer.' + TIER_HINTS[tier]);
            const places = capabilities.mode === 'vps' && tier !== 'low'
                ? [['vps', 'textLayer.tierOnServer'], ['compute', 'textLayer.tierOnComputer']] : [[capabilities.mode, null]];
            for (const [place, label] of places) {
                const available = capabilities.places[tier]?.includes(place);
                parts.push(menuItem('fa-file-pdf', label ? t(label, { tier: tierTitle(tier) }) : tierTitle(tier), () => startTextLayer(book, tier, place, toggle),
                    { disabled: !available, title: available ? hint : t('textLayer.unavailable', { hint }) }));
            }
        }
        menu.replaceChildren(...parts);
        clearTimeout(menuRefreshTimer);
        menuRefreshTimer = running.length
            ? setTimeout(() => { if (!menu.hidden) void renderTextLayerMenu(menu, book, toggle); }, 1500)
            : null;
    }

    async function startTextLayer(book, tier, place, toggle) {
        try {
            const result = await platform.textLayer.request(book, { tier, place, pages: 'all' });
            if (result.job) watchTextLayer(book, toggle);
            else alert(t('textLayer.allReady'));
        } catch (error) {
            alert(t('textLayer.startFailed', { error: bookErrorMessage(error) }));
        }
    }

    // While jobs run the card's button shows their progress; when they end the text-layer PDF joins the library.
    function watchTextLayer(book, toggle) {
        const watch = textLayerWatches.get(book.id);
        if (watch) { watch.toggle = toggle; return; }
        const entry = { toggle, timer: null, stopped: false };
        textLayerWatches.set(book.id, entry);
        const poll = async () => {
            if (entry.stopped) return;
            let state = null;
            try { state = await platform.textLayer.status(book); } catch { /* Try again shortly. */ }
            if (entry.stopped) return;
            const jobs = state?.jobs || [];
            const active = jobs.find(unfinishedJob);
            const running = !state || Boolean(active);
            const failed = !running && jobs.at(-1)?.status === 'failed' ? jobs.at(-1) : null;
            entry.toggle.dataset.state = running ? 'running' : failed ? 'failed' : 'ready';
            live(entry.toggle, 'textContent', () => t(running ? 'textLayer.menuBusy' : 'textLayer.menu'));
            live(entry.toggle, 'title', () => running ? t('textLayer.making', { job: active ? textLayerJobLabel(active) : '…' })
                : failed ? t('textLayer.makeFailed', { error: failed.error || '' }) : t('textLayer.menuTitle'));
            if (state?.edition) rememberEdition(state.edition);
            if (running) { entry.timer = setTimeout(poll, 2000); return; }
            textLayerWatches.delete(book.id);
        };
        void poll();
    }

    function stopWatches() {
        closeCardMenu();
        for (const entry of textLayerWatches.values()) {
            entry.stopped = true;
            clearTimeout(entry.timer);
        }
        textLayerWatches.clear();
    }

    function rememberEdition(edition) {
        const index = library().findIndex(item => item.id === edition.id);
        if (index >= 0) library()[index] = { ...library()[index], ...edition };
        else library().push(edition);
    }

    async function openTextLayer(edition) {
        rememberEdition(edition);
        await openBook(edition.id);
    }

    async function downloadEditionFile(edition, fileName, loadingMessage, errorKey) {
        showLoading(loadingMessage);
        try {
            await platform.textLayer.download(edition, fileName);
        } catch (error) {
            alert(t(errorKey, { error: bookErrorMessage(error) }));
        } finally {
            hideLoading();
        }
    }

    async function downloadTextLayer(book, edition) {
        await downloadEditionFile(edition, t('textLayer.editionFile', { title: book.title }),
            t('textLayer.editionDownloading'), 'textLayer.editionDownloadFailed');
    }

    // The EPUB is built (or found up to date) on request, then opened or downloaded like any book.
    async function prepareEpub(book) {
        showLoading(t('textLayer.epubPreparing'));
        try {
            const epub = await platform.textLayer.epub(book);
            rememberEdition(epub);
            return epub;
        } finally {
            hideLoading();
        }
    }

    async function openEpub(book) {
        let epub;
        try { epub = await prepareEpub(book); }
        catch (error) {
            alert(t('textLayer.epubPrepareFailed', { error: bookErrorMessage(error) }));
            return;
        }
        await openBook(epub.id);
    }

    async function downloadEpub(book) {
        let epub;
        try { epub = await prepareEpub(book); }
        catch (error) {
            alert(t('textLayer.epubDownloadFailed', { error: bookErrorMessage(error) }));
            return;
        }
        await downloadEditionFile(epub, `${book.title}.epub`, t('textLayer.epubDownloading'), 'textLayer.epubDownloadFailed');
    }
    return { isPdfBook, textLayerControls, rememberEdition, stopWatches };
}
