import { live, localeTag, onLocaleChange, outputLanguage, t } from '../frontend/src/i18n/index.js';
import { seriesInfo } from './wiki-sources.js';
import { filterModularWiki, normalizeBookCutoff, placeAtShare, seriesProgress } from './wiki-filter.js';
import { fillProviders, fillModels } from './reader-chat.js';
import { createLibraryMap } from './wiki-library.js';
import { wikiKey, wikiLinks } from './wiki-links.js';
import { node, button, icon, withCode, chapterName, pageName, percent, placeName, placeUrl, renderWikiPage, languageCode, volumeMark } from './wiki-page.js';
import { mountConceptMap, conceptTies, conceptWeights } from './wiki-concept-map.js';
import { createWikiWork, createFinishedMarks, timeLeftText } from './wiki-work.js';
import { createWikiRemark } from './wiki-remark.js';

/** While pages are being written, the new ones are fetched this often. */
const REFETCH_EVERY = 20000;

const el = id => document.getElementById('wiki-' + id);
function evidenceQuote({ quote, visualTraits }) {
    const block = node('blockquote', quote);
    if (!quote || !Array.isArray(visualTraits)) return block;
    const ranges = visualTraits.flatMap(trait => {
        const start = typeof trait === 'string' && trait ? quote.indexOf(trait) : -1;
        return start < 0 ? [] : [{ start, end: start + trait.length }];
    }).sort((a, b) => a.start - b.start || b.end - a.end);
    if (!ranges.length) return block;
    block.replaceChildren();
    let offset = 0;
    for (const { start, end } of ranges) {
        if (end <= offset) continue;
        block.append(quote.slice(offset, start), node('mark', quote.slice(Math.max(start, offset), end)));
        offset = end;
    }
    block.append(quote.slice(offset));
    return block;
}
function cover(url) {
    if (!url) return node('i', '', 'fa-solid fa-book');
    const img = node('img');
    img.alt = '';
    img.src = url;
    img.loading = 'lazy';
    return img;
}
function citation(name, href, external = false) {
    const a = node('a', name);
    a.href = href;
    if (external) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    return a;
}

/** The name of a volume: the one it goes by in the wiki's language, else its title without series and number. */
const volumeName = ({ name, title }) => name || (seriesInfo(title) && /^[^\d]*\d+\s*[-–—:]\s*(.+)$/u.exec(title)?.[1]) || title;

export function createReaderWiki({ accounts, send, connect, download, readPages, wikiPages, markFinished }) {
    const view = el('view'), form = el('form'), result = el('result'), status = el('status');
    const page = el('page'), pageLabel = el('page-label');
    const epubPosLabel = el('epub-position-label'), epubPos = el('epub-position');
    const isPdfBook = book => {
        if (!book) return false;
        if (book.format) return String(book.format).toLowerCase() === 'pdf';
        if (book.type) return String(book.type).toLowerCase() === 'pdf';
        if (book.fileName) return /\.pdf$/i.test(book.fileName);
        if (book.bookUrl) return /\.pdf(?:[?#]|$)/i.test(book.bookUrl);
        return false;
    };
    const kindSelect = el('kind');
    const provider = el('provider'), books = el('books'), mobile = el('mobile-book');
    const search = el('filter'), library = document.getElementById('library-view');
    const filterBar = el('filter-bar'), viewSeries = el('view-series'), viewSeriesStrip = el('view-series-strip');
    const viewPageLabel = el('view-page-label'), viewPage = el('view-page'), viewMode = el('view-mode');
    const viewSliderLabel = el('view-slider-label');
    const viewSlider = el('view-slider'), viewSliderReadout = el('view-slider-readout');
    const viewReset = el('view-reset');
    const languageSelect = el('language');
    const followInterfaceLanguage = () => { if (languageSelect) languageSelect.value = outputLanguage(); };
    followInterfaceLanguage();
    onLocaleChange(() => { followInterfaceLanguage(); retranslate(); });
    const contextModeSelect = el('context-mode');
    const filterSummary = el('filter-summary');
    // Where the reader has pulled the limit to: the volume by its `index`, the `place` in it (a page of a PDF, else percent)
    // and whether they had called that volume `read`. Null where they really are.
    let moved = null;
    const markRead = createFinishedMarks(markFinished);
    const atlas = createLibraryMap({
        markRead, send, connect, download, readPages, el, node, citation,
        dateLabel: ts => date(ts),
        haltPages: () => work.halt(),
        onGraphChange: () => { if (session) void refreshVersions(session.signal); },
        onOpenWiki: ({ bookId, versionId, articleTitle }) => {
            if (!bookId || !versionId) return;
            choose(bookId, { open: false });
            if (!selection) return;
            const found = versions.find(v => v.id === versionId)
                || versions.find(v => v.bookId === bookId && (v.id === 'unified:' + bookId || v.id === 'atlas:' + bookId))
                || { bookId, id: versionId };
            const version = found.earlier ? found : seriesOf(bookId) || found;
            // Without an entry to go to, a series opens at the volume and not at its most linked subject.
            const title = articleTitle || (version.series && recordOf(bookId)?.title);
            void openVersion(version, title ? new URLSearchParams({ title }) : null);
        }
    });
    const model = el('model');
    let linkedAccounts = [], chosenWriter = null;
    const modelLabel = data => linkedAccounts.flatMap(a => a.models || []).find(m => m.id === data.model)?.name || data.model || data.provider;
    let items = [], selection, session, operation, ready = false;
    let versions = [], archiveReady = false, booksReady = false, canRedo = false;
    // What stands on the screen: a wiki, the limit it is shown up to and the subjects open within that limit.
    let screen = null, conceptMap = null, fetched = { at: 0, step: 0 }, asking = 0;
    // The reader's way through it, kept while the limit moves and new pages arrive.
    let subject = '', mapSubject = '', trail = [], onMap = false, drawn = '', artError = null, writeError = null;
    const article = el('article'), jump = el('jump'), indexFilter = el('index-filter');
    const work = createWikiWork({ service: wikiPages, onChange: onWork });
    const remark = createWikiRemark({
        work, connect, holds: bookId => holds(bookId), link: title => subjectLink(title),
        shows: ({ bookId, title }) => !!entryOf(title) && (viewMode.value === 'nonfiction' || !screen.wiki.series
            || screen.wiki.books.findIndex(book => book.bookId === bookId) <= screen.limit.index),
        target() {
            const { wiki, body: { bookId } } = screen || { body: {} };
            if (!wiki?.series && wiki?.id !== 'unified:' + bookId) return null;
            const writer = writerOf(wiki);
            return { bookId, versionId: wiki.id, title: onMap ? mapSubject : subject, ready, ...writer, modelName: modelLabel(writer) };
        }
    });
    const date = time => new Intl.DateTimeFormat(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }).format(time);
    const say = text => live(status, 'textContent', text);

    const recordOf = id => items.find(({ book }) => book.id === id)?.book;
    /** The common wiki of the series a book belongs to, as the list of saved wikis has it. */
    const seriesOf = id => versions.find(v => v.series && v.memberBookIds.includes(id)) || null;
    const records = id => versions.filter(v => v.bookId === id || v.memberBookIds?.includes(id));

    const place = versionOrScope => {
        const scope = versionOrScope?.boundary !== undefined ? versionOrScope.boundary : versionOrScope;
        const modular = !!(versionOrScope?.modular || scope?.modular);
        const fromAtlas = !!(versionOrScope?.fromAtlas || scope?.fromAtlas);
        const kind = versionOrScope?.kind || scope?.kind;
        if (modular) {
            const kindLabel = t(kind === 'nonfiction' ? 'wikiView.scopeNonfiction' : 'wikiView.scopeFiction');
            if (fromAtlas) return t('wikiView.fromMapScope', { kind: kindLabel });
            const count = versionOrScope?.memberBookIds?.length || scope?.bookCount || 1;
            const seriesPart = count > 1 ? t('wikiView.seriesScope', { count }) + ' · ' : '';
            return `Wiki · ${seriesPart}${kindLabel}`;
        }
        return scope?.page ? (scope.volume ? t('wikiView.volume', { n: scope.volume }) + ' · ' : '') + t('wikiView.upToPage', { n: scope.page })
            : t('wikiView.unknownScope');
    };

    function clearResult() {
        conceptMap?.dispose();
        conceptMap = screen = artError = writeError = moved = null;
        asking++;
        subject = mapSubject = drawn = '';
        trail = [];
        canRedo = onMap = false;
        el('map').hidden = el('concept').hidden = true;
        el('columns').hidden = el('index').hidden = false;
        filterBar.hidden = true;
        result.hidden = el('controls').hidden = true;
        el('heading').classList.remove('is-compact');
        article.removeAttribute('lang');
        for (const id of ['index-list', 'jump', 'article', 'citations', 'coverage']) el(id).replaceChildren();
        indexFilter.value = '';
        el('references').open = false;
        el('place').textContent = '';
        showWriting();
    }

    function update() {
        const linked = !!provider.value;
        el('provider-label').hidden = !provider.options.length;
        el('connect').hidden = linked || !ready;
        el('create').disabled = !ready || !selection || !!operation;
        el('create').textContent = t(operation ? 'wikiView.preparing' : 'wiki.openWiki');
        el('sharing').textContent = t(!ready ? 'wikiView.checkingAccounts' : linked ? 'wikiView.sharing'
            : provider.options.length ? 'wikiView.sharingChoose' : 'wikiView.sharingConnect');
        el('redo').hidden = !linked || !canRedo;
        for (const button of el('versions').querySelectorAll('button')) button.disabled = !!operation;
        el('options').disabled = !!operation;
        el('cancel').hidden = !operation;
        form.hidden ||= !!(selection && seriesOf(selection.book.id));
    }

    function setAccounts(list) {
        if (!session) return;
        fillProviders(provider, list, provider.value);
        linkedAccounts = list;
        fillModels(model, list.find(a => a.id === provider.value));
        atlas.setAccounts(list);
        if (selection && !el('saved').hidden && !operation) renderVersions();
        ready = true;
        update();
        showWriting();
        if (screen && !onMap && entryOf(subject)) showSubject();
    }

    function stop() {
        operation?.abort();
        operation = null;
        status.textContent = '';
    }

    /** The wiki to show for a book: that of its series, else the one its map reading wrote, else the newest. */
    const bestRecord = id => {
        const list = records(id);
        return seriesOf(id) || list.find(v => v.id === 'unified:' + id) || list.find(v => !v.fromAtlas) || list[0];
    };

    /** The shelf as the list shows it: one row for the volumes that share a wiki, else one for each book. */
    function shelf() {
        const shown = new Set();
        return items.flatMap(({ book, url }) => {
            if (shown.has(book.id)) return [];
            const series = seriesOf(book.id);
            if (!series) {
                const saved = records(book.id);
                return [{ id: book.id, titles: [book.title], url, count: saved.length, note: !saved.length ? '' : saved.every(v => v.fromAtlas) ? t('wikiView.fromMap') : t('wikiView.savedCount', { count: saved.length }) }];
            }
            const volumes = items.filter(item => series.memberBookIds.includes(item.book.id));
            for (const item of volumes) shown.add(item.book.id);
            return [{
                id: series.bookId, titles: [series.seriesName, ...volumes.map(item => item.book.title)], count: 1,
                url: volumes.find(item => item.book.id === series.bookId)?.url, note: t('wikiView.sharedBy', { count: volumes.length })
            }];
        });
    }

    function choose(id, { open = true } = {}) {
        stop();
        clearResult();
        atlas.close();
        if (id === 'library') {
            selection = null;
            mobile.value = 'library';
            form.hidden = el('heading').hidden = el('saved').hidden = el('empty').hidden = true;
            renderList();
            atlas.open(items);
            return;
        }
        history.replaceState(null, '', '/wiki');
        selection = items.find(entry => entry.book.id === id);
        const together = seriesOf(id), row = together?.bookId || id;
        mobile.value = row || '';
        form.hidden = el('heading').hidden = !selection;
        el('empty').hidden = !!selection;
        for (const btn of books.querySelectorAll('button')) btn.setAttribute('aria-pressed', String(btn.dataset.id === row));
        renderVersions();
        if (!selection) return;
        const { book, url } = selection;
        el('title').textContent = together?.seriesName || book.title;
        el('cover').replaceChildren(cover(together ? items.find(item => item.book.id === row)?.url : url));
        kindSelect.value = 'auto';
        const pdf = isPdfBook(book);
        if (pageLabel) pageLabel.hidden = !pdf;
        page.required = pdf;
        if (epubPosLabel) epubPosLabel.hidden = pdf;
        page.value = pdf ? book.readerPosition?.globalPage || book.pageIndex || 1 : 1;
        showPlace();
        update();
        const best = open && bestRecord(id);
        if (!best) return;
        form.hidden = el('saved').hidden = true;
        void openVersion(best);
    }

    /** What the form says about how far the chosen book is read, and what the wiki makes of it. */
    function showPlace() {
        const { book } = selection, pdf = isPdfBook(book);
        if (!pdf) {
            const norm = normalizeBookCutoff(book, { pdf: false });
            const pct = norm.wholeBookRatio != null ? Math.round(norm.wholeBookRatio * 100) : 0;
            const totalCh = Number(book.readerPosition?.totalChapters || book.totalChapters || 0);
            const chNum = norm.section != null && norm.section >= 0 ? norm.section + 1 : 1;
            const chLabel = totalCh > 0 ? t('wikiView.chapterOf', { n: chNum, total: totalCh }) : t('wikiView.chapter', { n: chNum });
            if (epubPos) epubPos.textContent = norm.unread ? t('wikiView.notStarted') : `${chLabel} · ${percent(pct)}`;
        }
        el('page-hint').textContent = t(pdf ? 'wikiView.hintPdf' : 'wikiView.hintEpub') + (seriesInfo(book.title) ? ' ' + t('wikiView.hintSeries') : '');
    }

    /** The texts that stand already, again in the language that was chosen now. */
    function retranslate() {
        if (!session) return;
        refreshBooks();
        if (selection) {
            showPlace();
            if (!el('saved').hidden && !operation) renderVersions();
        }
        update();
        if (screen) {
            showSources(screen.wiki, screen.body);
            drawn = '';
            renderWiki(screen.wiki, screen.body);
        }
        void work.refresh();
    }

    function renderList() {
        const term = search.value.trim().toLocaleLowerCase('tr'), current = selection?.book.id;
        const found = shelf().filter(({ titles }) => titles.some(title => title.toLocaleLowerCase('tr').includes(term)));
        books.replaceChildren(...found.map(({ id, titles, url, note }) => {
            const item = button('', () => choose(id));
            item.dataset.id = id;
            item.setAttribute('aria-pressed', String(!!current && (seriesOf(current)?.bookId || current) === id));
            const title = node('div');
            title.append(node('span', titles[0]));
            if (note) title.append(node('small', note));
            item.append(cover(url), title);
            return item;
        }));
        if (!found.length && term) books.append(node('p', t('wikiView.noBook')));
    }

    function refreshBooks() {
        mobile.replaceChildren(new Option(t('wiki.libraryMap'), 'library'), ...shelf().map(({ id, titles, count }) => new Option((count ? '✓ ' : '') + titles[0], id)));
        renderList();
        if (selection) mobile.value = seriesOf(selection.book.id)?.bookId || selection.book.id;
    }

    function setBooks(list, urls) {
        items = list.map((book, i) => ({ book, url: urls[i] }));
        booksReady = true;
        if (archiveReady) selectInitial();
    }

    function selectInitial() {
        refreshBooks();
        if (atlas.visible()) return;
        const existing = items.find(item => item.book.id === selection?.book.id);
        if (existing && existing.book.title === selection.book.title) return;
        const params = new URLSearchParams(location.search);
        if (params.has('library')) return choose('library');
        const version = versions.find(v => v.id === params.get('v'));
        const bookOf = id => items.find(item => item.book.id === id)?.book;
        // Without an address the wiki of the book that was read last opens; among unread ones the newest.
        const latest = list => list.reduce((top, id) => (!top || (bookOf(id).positionUpdatedAt || 0) > (bookOf(top).positionUpdatedAt || 0) ? id : top), null);
        const written = versions.filter(v => bookOf(v.bookId));
        const requested = version?.bookId || (bookOf(params.get('book')) && params.get('book'))
            || latest(written.filter(v => !v.fromAtlas).map(v => v.bookId)) || latest(written.map(v => v.bookId));
        choose(requested || items[0]?.book.id, { open: !version });
        // A volume's own wiki is read within that of its series.
        if (version && selection) void openVersion(version.earlier ? version : seriesOf(version.bookId) || version, params);
    }

    function renderVersions() {
        const container = el('versions');
        container.replaceChildren();
        el('saved').hidden = true;
        if (!selection) return;
        const series = seriesOf(selection.book.id);
        const rows = !series ? records(selection.book.id)
            : [series, ...series.memberBookIds.flatMap(id => records(id).filter(v => v !== series))];
        // A series is one saved wiki like any other; the records its volumes gave to it wait behind a line of their own.
        const parts = node('details'), partList = node('div', '', 'wiki-version-parts');
        for (const version of new Set(rows)) {
            const within = series && version !== series && !(version.memberBookIds?.length > 1);
            const name = within ? volumeName(recordOf(version.bookId)) : version === series ? `${series.seriesName} · ${t('wikiView.sharedBy', { count: series.memberBookIds.length })}` : place(version);
            // What a volume gave to the common wiki is read there; here it can only be taken out.
            const closed = within && !version.earlier;
            const open = closed ? node('div') : button('', () => openVersion(version));
            const label = node('span');
            const scope = version.boundary;
            label.append(node('strong', name), node('small', date(version.created) + ' · ' + modelLabel(version) +
                (version.fromAtlas ? ' · ' + t('wikiView.syncedWithMap') : '') + (version.earlier ? ' · ' + t('wikiView.earlierReading') : '') +
                (scope?.web ? ' · ' + t('wikiView.withEarlier') : '') + (scope ? '' : ' · ' + t('wikiView.maySpoil'))));
            open.append(label, ...(closed ? [] : [node('span', t('wikiView.open'))]));
            const row = node('div', '', 'wiki-version');
            (closed ? partList : container).append(row);
            row.append(open);
            if (version === series) continue;
            const remove = button(t('common.delete'), null, 'wiki-remove');
            remove.setAttribute('aria-label', t('wikiView.deleteRecord', { name: name + ' · ' + date(version.created) }));
            remove.onclick = () => {
                const yes = button(t('wikiView.confirmDelete'), () => deleteVersion(version), 'wiki-remove');
                const no = button(t('wikiView.keep'), () => { row.replaceChildren(open, remove); remove.focus(); });
                row.replaceChildren(node('span', t('wikiView.askDelete', { name })), no, yes);
                no.focus();
            };
            row.append(remove);
        }
        if (partList.childElementCount) {
            parts.append(node('summary', t('wikiView.volumeRecords', { count: partList.childElementCount })), partList);
            container.append(parts);
        }
        el('saved').hidden = !container.childElementCount;
    }

    async function deleteVersion(version) {
        if (operation || !selection) return;
        const controller = operation = new AbortController();
        const { signal } = controller;
        update();
        try {
            for await (const data of send('wiki', 'delete', { bookId: version.bookId, versionId: version.id }, signal)) {
                signal.throwIfAborted();
                versions = data.versions;
                refreshBooks();
                renderVersions();
                el('title').textContent = seriesOf(selection.book.id)?.seriesName || selection.book.title;
                form.hidden = false;
                say(() => t('wikiView.deleted'));
            }
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        } finally {
            if (operation === controller) { operation = null; update(); }
        }
    }

    async function refreshVersions(signal) {
        try {
            for await (const event of send('wiki', 'list', {}, signal)) {
                if (!signal.aborted) {
                    versions = event.versions;
                    refreshBooks();
                    if (selection && !operation && result.hidden) renderVersions();
                }
            }
        } catch { /* non-fatal background refresh */ }
    }

    async function loadVersions(signal) {
        let errorMessage = '';
        try {
            for await (const event of send('wiki', 'list', {}, signal)) {
                if (!signal.aborted) versions = event.versions;
            }
        } catch (error) {
            errorMessage = t('wikiView.listFailed') + ' ' + error.message;
        } finally {
            if (!signal.aborted) {
                archiveReady = true;
                if (booksReady) selectInitial();
                if (errorMessage) status.textContent = errorMessage;
            }
        }
    }

    async function openVersion(version, params) {
        if (operation || !selection) return;
        const controller = operation = new AbortController();
        const { signal } = controller;
        say(() => t('wikiView.opening'));
        update();
        try {
            const body = {
                bookId: version.bookId,
                versionId: version.id,
                page: Number(page.value) || selection.book.readerPosition?.globalPage || 1,
                volume: seriesInfo(selection.book.title)?.volume || null,
                totalPages: selection.book.readerPosition?.totalPages || null
            };
            for await (const event of send('wiki', 'saved', { bookId: version.bookId, versionId: version.id }, signal)) {
                signal.throwIfAborted();
                if (!event.wiki) throw new Error(t('wikiView.recordMissing'));
                show(event.wiki, body, params);
                const asked = params?.get('title');
                if (asked && !entryOf(asked)) say(() => t('wikiView.entryLater', { title: asked }));
            }
        } catch (error) {
            if (!signal.aborted) {
                form.hidden = false;
                renderVersions();
                status.textContent = error.message;
            }
        } finally {
            if (operation === controller) { operation = null; update(); }
        }
    }

    const several = wiki => wiki.books?.length > 1;
    const volumeOf = ({ volume }, index) => volume ?? index + 1;
    /** The contents of the book a place lies in. */
    const chaptersOf = (wiki, body, id) => (wiki.series ? wiki.books.find(({ bookId }) => bookId === id)?.chapters : id === body.bookId ? wiki.chapters : null);
    const chaptersAt = pos => chaptersOf(screen.wiki, screen.body, pos?.bookId || screen.body.bookId);

    /** Where the limit stands: the volume by its `index`, `filter` for what may show, `slider` (up to `end`) and `readout` for
     *  the bar above the wiki. `whole` tells that the volume is open to its end. */
    function readingLimit(wiki, body) {
        const index = moved?.index ?? (several(wiki) ? seriesProgress(wiki.books.map(({ bookId }) => recordOf(bookId))).index : 0);
        const meta = wiki.books?.[index], id = meta?.bookId || body.bookId, book = recordOf(id) || selection?.book;
        const pdf = meta?.pdf ?? /\.pdf$/i.test(book?.fileName || '');
        const at = { mode: viewMode.value || wiki.kind || 'fiction', bookId: id, volume: meta?.volume ?? (Number(body.volume) || null) };
        let limit = normalizeBookCutoff(book, { pdf, totalPages: meta?.totalPages });
        if (pdf) {
            const end = Math.max(1, meta?.totalPages || Number(body.totalPages) || 1);
            const page = Math.max(1, Math.min(end, moved?.place || limit.targetPage || Number(body.page) || 1));
            return { index, pdf, end, slider: page, whole: page === end, readout: t('wikiView.pageOf', { n: page, total: end }), filter: { ...at, page, totalPages: end } };
        }
        const sections = meta?.totalSections || Math.max(1, Object.keys(wiki.sources || {}).filter(k => k.startsWith('C') || k.includes('_C')).length);
        if (moved) {
            const share = moved.place / 100, reach = share * sections, even = Math.min(sections - 1, Math.floor(reach));
            limit = share <= 0 ? { unread: true } : share >= 1 ? { unlimited: true } : {
                ...(placeAtShare(wiki.sources, id, share) || { section: even, sectionRatio: Math.min(1, reach - even) }), wholeBookRatio: share
            };
        }
        const { unread = false, unlimited = false, section, sectionChar, sectionRatio, wholeBookRatio } = limit;
        const slider = unread ? 0 : unlimited ? 100 : Math.round((wholeBookRatio ?? ((section ?? 0) + (sectionRatio ?? 1)) / sections) * 100);
        const chapters = chaptersOf(wiki, body, id);
        return {
            index, pdf, end: 100, slider, whole: slider === 100,
            readout: unread ? t('wikiView.notStarted') : unlimited ? t('wikiView.wholeBook') : section != null ? `${chapterName(chapters, section)} (${percent(slider)})` : percent(slider),
            filter: { ...at, ...(unlimited ? { wholeBookRatio: 1 } : { unread, section, sectionChar, sectionRatio, wholeBookRatio }) }
        };
    }

    /** Volumes that the limit takes in and the server has held back until now. */
    const heldBack = () => !!screen.wiki.books?.some(({ locked }, i) => locked && (viewMode.value === 'nonfiction' || i <= screen.limit.index));

    /** The bar with the limit, and how much of the wiki is open within it. */
    function showLimit() {
        const { wiki, limit, filtered: { effectiveKind, totalArticles, hiddenArticles } } = screen;
        const all = effectiveKind === 'nonfiction', series = several(wiki);
        filterBar.hidden = false;
        viewSeries.hidden = all || !series;
        for (const [i, item] of [...viewSeriesStrip.children].entries()) {
            const last = i === limit.index;
            item.dataset.state = i < limit.index || (last && limit.whole) ? 'done' : last && limit.slider > 0 ? 'active' : 'locked';
            item.style.setProperty('--read', limit.slider / limit.end * 100 + '%');
            item.setAttribute('aria-pressed', String(last && limit.whole));
        }
        viewSliderLabel.hidden = all;
        viewSlider.min = limit.pdf ? '1' : '0';
        viewSlider.max = String(limit.end);
        viewSlider.value = String(limit.slider);
        const volume = series && volumeOf(wiki.books[limit.index], limit.index);
        viewSliderReadout.textContent = !series ? limit.readout : limit.whole ? t('wikiView.toEndOfBook', { n: volume }) : `${t('wikiView.book', { n: volume })} · ${limit.readout}`;
        viewPageLabel.hidden = all || !limit.pdf;
        viewPage.value = String(limit.slider);
        viewReset.hidden = all || !(moved || (series && wiki.books.some(({ bookId }) => recordOf(bookId)?.finishedAt)));
        viewReset.title = series ? t('wikiView.resetTitle') : '';
        // A series also counts what lies in the volumes that are not opened yet.
        const total = wiki.total ?? totalArticles, open = totalArticles - hiddenArticles;
        filterSummary.textContent = heldBack() ? t('wikiView.openingChosen')
            : open < total ? t('wikiView.someOpen', { open, total }) : t('wikiView.allOpen', { count: total });
    }

    const entryOf = title => screen?.entries.get(wikiKey(title)) || null;
    const addressOf = (title, graph = false) => '/wiki?' + new URLSearchParams({
        v: screen.wiki.id, ...(title ? { title } : {}), ...(graph ? { view: 'links' } : {})
    });

    /** The way to another subject's page, or null while that subject is still hidden. */
    function subjectLink(title, words = title) {
        if (!entryOf(title)) return null;
        const link = citation(words, addressOf(title));
        link.className = 'wiki-link';
        link.onclick = event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            openSubject(title);
        };
        return link;
    }

    /** The place a note rests on, in the wikis that are not written from the book's own places. */
    function sourceLink(ref) {
        const { wiki, body } = screen, meta = wiki.sources?.[ref], raw = String(ref || ''), n = Number(raw.slice(1));
        const shop = volume => wiki.volumes?.find(v => v.volume === volume)?.url;
        if (meta?.externalVolume != null) return citation(t('wikiView.volume', { n: meta.externalVolume }) + ' · Apple Books ↗', meta.url || shop(meta.externalVolume), true);
        if (Number.isInteger(meta?.section) && !meta.pdf) return citation(placeName(meta, chaptersAt), placeUrl({ bookId: body.bookId, ...meta }));
        if (meta?.bookId) {
            const of = several(wiki) && meta.title ? meta.title + ' · ' : '', at = '/book/' + encodeURIComponent(meta.bookId);
            if (meta.chapter != null) return citation(of + t('wikiView.chapter', { n: meta.chapter }), at + '?from=wiki');
            const page = meta.page || 1;
            return citation((meta.volume != null ? t('wikiView.volume', { n: meta.volume }) + ' · ' : of) + pageName(page), `${at}?page=${page}&from=wiki`);
        }
        const at = '/book/' + encodeURIComponent(body.bookId);
        if (raw.startsWith('P')) return citation(pageName(n), `${at}?page=${n}&from=wiki`);
        if (raw.startsWith('C')) return citation(chapterName(wiki.chapters, n - 1), at + '?from=wiki');
        return citation(t('wikiView.volume', { n }) + ' · Apple Books ↗', shop(n), true);
    }

    /** A subject without a page yet: the notes of the reading, each with its line of the book. */
    function notesOf(entry) {
        const { articles } = screen;
        const parts = [node('h3', entry.title)];
        for (const paragraph of entry.paragraphs) {
            const p = node('p');
            for (const { text, target } of paragraph.parts) {
                const link = target !== undefined && subjectLink(articles[target].title, text);
                p.append(...(link ? [link] : withCode(text)));
            }
            const details = node('details');
            details.append(node('summary', t('wikiView.showSource')), evidenceQuote(paragraph), sourceLink(paragraph.source));
            parts.push(p, details);
        }
        if (entry.links.size) {
            const related = node('nav', '', 'wiki-related');
            related.append(node('h4', t('wikiPage.ties')));
            for (const [id, kind] of entry.links) {
                const item = subjectLink(articles[id].title);
                item.append(node('small', kind === 'out' ? t('wikiView.mentioned') : kind === 'in' ? t('wikiView.leadsHere') : t('wikiView.sharedSource') + ' · ' + sourceLink(kind).textContent));
                related.append(item);
            }
            parts.push(related);
        }
        return parts;
    }

    /** The book a subject is drawn and spoken for, by the title it has there: in a series the newest volume that is open. */
    function homeOf({ title, home }) {
        const { wiki, body: { bookId } } = screen;
        return home ? { ...home, versionId: wiki.books.find(book => book.bookId === home.bookId)?.versionId } : { bookId, title, versionId: wiki.id };
    }

    /** How the picture of a subject stands, and what can be done about it. */
    function artOf(entry) {
        const { wiki, limit } = screen, { bookId, title, versionId } = homeOf(entry), state = work.picture(bookId, title);
        const drawn = entry.pictured || { bookId, title };
        // Of an earlier volume everything may be drawn; within its own wiki a volume has no number.
        const view = bookId === limit.filter.bookId ? { ...limit.filter, volume: null } : { mode: 'nonfiction' };
        const attempt = async call => {
            artError = null;
            try { await call(); }
            catch (error) { artError = { title: entry.title, text: error.message }; }
            if (screen?.wiki.id === wiki.id) showSubject();
        };
        return {
            busy: state && !state.error ? state.status : '',
            error: state?.error || (artError?.title === entry.title ? artError.text : ''),
            load: entry.picture ? () => work.url(drawn.bookId, drawn.title, entry.picture) : null,
            painters: linkedAccounts.filter(({ id, linked, piProLinked }) => (id === 'gpt' ? linked : id === 'gemini' && piProLinked))
                .map(({ id, name }) => ({ id, name })),
            draw: by => attempt(() => {
                const writer = writerOf(wiki);
                return work.draw(bookId, { title, versionId, ...(by && by !== writer.provider ? { provider: by } : writer), view });
            }),
            remove: () => {
                if (window.confirm(t('wikiView.askDeletePicture'))) void attempt(async () => { await work.remove(drawn.bookId, drawn.title); await refetch(); });
            }
        };
    }

    /** Under what a section of a page stands: in a series what happens stands under its volume, a book's own page is a summary. */
    function partOf({ about, volume }, entry) {
        if (entry.book) return { name: t('wikiView.summary'), title: t('wikiView.summary') };
        if (volume == null || about === 'look' || about === 'personality') return null;
        const to = screen.books.find(({ book }) => book.volume === volume)?.title;
        const name = t('wikiView.book', { n: volume });
        return { name, title: name + (to ? ' · ' + to : ''), to };
    }

    /** What is asked of the server to write the long page of one entry, where it stands open: null while nothing is missing,
     *  nobody can write or the writing of the whole wiki is on its way to it. */
    function toWrite(entry) {
        const { wiki, body: { bookId } } = screen, job = work.pages();
        const missing = entry.book ? entry.unwritten : entry.unwritten ?? !entry.page;
        if (!missing || !wiki.modular || (several(wiki) && !wiki.series) || !ready || !pageWriterOf(wiki).provider || work.remark()?.running) return null;
        if (job?.running && holds(job.bookId) && !work.asked().length) return null;
        return entry.book ? [entry.book.bookId, { versionId: entry.book.versionId, about: true }]
            : [bookId, { versionId: wiki.id, title: entry.title, all: viewMode.value === 'nonfiction' }];
    }

    /** Whether this entry's page is asked for already: 'writing' or 'waiting' behind others. */
    function asksFor(entry) {
        const id = entry.book?.versionId || screen.wiki.id, title = entry.book ? '' : entry.title;
        const at = work.asked().findIndex(item => item.versionId === id && item.title === title);
        return at < 0 ? '' : at ? 'waiting' : 'writing';
    }

    /** Under the title of an entry without its long page: what stands there instead, and the button that has it written. */
    function writeBar(entry) {
        const state = asksFor(entry), call = !state && toWrite(entry);
        if (!state && !call) return null;
        const bar = node('div', '', 'wiki-write');
        if (state) {
            bar.append(node('span', t(state === 'writing' ? 'wikiView.writingThis' : 'wikiView.waitingThis')));
            return bar;
        }
        const run = button(t(entry.page && !entry.book ? 'wikiView.writeOthers' : 'wikiView.writeThis'), async () => {
            run.disabled = true;
            writeError = null;
            const [bookId, body] = call;
            try { await work.write(bookId, { ...body, ...pageWriterOf(screen.wiki) }); }
            catch (error) { writeError = { title: entry.title, text: error.message }; }
            if (screen) showSubject();
        });
        const said = writeError?.title === entry.title ? writeError.text
            : entry.book ? t('wikiView.writeCost') : entry.page ? t('wikiView.volumesMissing', { count: entry.unwritten }) : entry.unwritten > 1 ? t('wikiView.notesOnlyVolumes', { count: entry.unwritten }) : t('wikiView.notesOnly');
        bar.append(run, node('span', said));
        return bar;
    }

    function showSubject() {
        const entry = entryOf(subject), home = homeOf(entry);
        for (const item of el('index-list').querySelectorAll('button')) item.setAttribute('aria-pressed', String(item.dataset.title === entry.title));
        jump.value = entry.title;
        history.replaceState(null, '', addressOf(entry.title));
        // The same page stays as it is while other pages arrive: what the reader unfolded stays open.
        const now = JSON.stringify([entry.title, entry.page || entry.paragraphs, entry.picture, work.picture(home.bookId, home.title), artError, writeError, !!toWrite(entry), asksFor(entry), screen.articles.length, trail.at(-1)]);
        if (now === drawn) return;
        drawn = now;
        const last = trail.findLast(title => entryOf(title));
        const back = last && button('', () => { trail = trail.slice(0, trail.lastIndexOf(last)); openSubject(last, true); }, 'wiki-back');
        back?.append(icon('arrow-left'), last);
        article.lang = languageCode(entry.page?.language);
        const [head, ...rest] = entry.page ? renderWikiPage(entry, {
            bookId: home.bookId, chapters: chaptersAt, link: subjectLink, partOf: section => partOf(section, entry),
            art: entry.book ? { cover: items.find(({ book }) => book.id === entry.book.bookId)?.url || null } : artOf(entry),
            talk: entry.character ? `/book/${encodeURIComponent(home.bookId)}?${new URLSearchParams({ from: 'wiki', talk: entry.title })}` : null,
            showOnMap: () => { mapSubject = entry.title; setView(true); }
        }) : notesOf(entry);
        const bar = writeBar(entry);
        article.replaceChildren(...(back ? [back] : []), head, ...(bar ? [bar] : []), ...rest);
    }

    function openSubject(title, back = false) {
        if (!back && subject !== title) trail.push(subject);
        subject = title;
        if (onMap) setView(false);
        else showSubject();
        article.focus({ preventScroll: true });
        const { top } = article.getBoundingClientRect();
        if (top < 0 || top > innerHeight / 2) article.scrollIntoView({ block: 'start' });
    }

    /** The pages of the wiki, or its concept map in their place. */
    function setView(graph) {
        onMap = graph;
        el('columns').hidden = graph;
        el('concept').hidden = !graph;
        el('read').setAttribute('aria-pressed', String(!graph));
        el('links').setAttribute('aria-pressed', String(graph));
        conceptMap?.dispose();
        conceptMap = null;
        if (!graph) return showSubject();
        const { articles, wiki } = screen, focus = entryOf(mapSubject);
        conceptMap = mountConceptMap(el('concept'), {
            title: (wiki.series ? wiki.seriesName : selection?.book.title) || '', series: !!wiki.series, entries: articles, focus: focus?.book ? null : focus,
            openPage: entry => openSubject(entry.title),
            thumbnail(entry) {
                const { bookId, title } = entry.pictured || homeOf(entry);
                return entry.picture ? work.url(bookId, title, entry.picture) : null;
            },
            onFocus(entry) {
                mapSubject = entry?.title || '';
                history.replaceState(null, '', addressOf(mapSubject, true));
            }
        });
    }

    function renderIndex() {
        const list = el('index-list'), groups = new Map();
        for (const entry of screen.articles) groups.set(entry.group, [...(groups.get(entry.group) || []), entry]);
        list.replaceChildren();
        jump.replaceChildren();
        // A story is looked up by its people, the largest heading; a book of ideas in the order in which it unfolds.
        const opens = entries => Math.min(...entries.flatMap(({ paragraphs }) => paragraphs.map(({ pos }) => pos?.ratio ?? 1)));
        const unfolds = screen.wiki.kind === 'nonfiction';
        const headings = [...groups].sort(([, a], [, b]) => (unfolds && opens(a) - opens(b)) || b.length - a.length);
        for (const [title, entries] of screen.books.length ? [[t('wikiView.books'), screen.books], ...headings] : headings) {
            const block = node('section'), options = node('optgroup');
            block.append(node('h3', title));
            options.label = title;
            for (const entry of entries) {
                const item = button(entry.title, () => openSubject(entry.title));
                item.dataset.title = entry.title;
                block.append(item);
                options.append(new Option(entry.title, entry.title));
            }
            list.append(block);
            jump.append(options);
        }
        filterIndex();
    }

    function filterIndex() {
        const term = wikiKey(indexFilter.value);
        for (const block of el('index-list').children) {
            const found = [...block.querySelectorAll('button')].filter(item => !(item.hidden = !wikiKey(item.textContent).includes(term)));
            block.hidden = !found.length;
        }
    }

    /** A volume of the series as an entry: what a catalogue says about it, then its story as far as the reader has come. */
    function bookEntry({ seriesName, language, books }, { page, ...book }, i) {
        const fact = (label, value) => (value ? [{ label, value: String(value), refs: [] }] : []);
        const beside = at => (books[at] ? `[[${volumeName(books[at])}]]` : '');
        const told = !!page?.sections.length || !!page?.lead.length, unwritten = !!book.versionId && !book.locked && !page;
        return {
            title: volumeName(book), aliases: [book.title], book, unwritten, note: told ? '' : t(unwritten ? 'wikiView.bookNotWritten' : book.versionId || book.locked
                ? 'wikiView.bookLater' : 'wikiView.bookUnwritten'),
            page: {
                refs: [], lead: [], sections: [], ...page, language, quote: null, links: [], type: t('wikiView.bookOfSeries', { series: seriesName, n: volumeOf(book, i) }),
                card: [...fact(t('wikiView.author'), book.author), ...fact(t('wikiView.firstPublished'), book.year), ...fact(t('wikiView.previousBook'), beside(i - 1)), ...fact(t('wikiView.nextBook'), beside(i + 1))]
            }
        };
    }

    /** Shows `wiki` up to the reader's limit. `params` are those of an address that leads into it. */
    function renderWiki(wiki, body, params = null) {
        const limit = wiki.modular ? readingLimit(wiki, body) : { filter: {} };
        const filtered = filterModularWiki(wiki, limit.filter);
        const articles = wikiLinks(filtered.groups);
        // The headings a written page stands under hold for the whole book; those of the notes differ from part to part.
        for (const entry of articles) entry.group = entry.page?.group || filtered.groups[entry.category].title;
        const books = (filtered.books || []).map((book, i) => bookEntry(wiki, book, i)), entries = new Map();
        // A subject answers to every name it had in one of the volumes, its own title first.
        for (const names of [entry => [entry.title], entry => entry.aliases || []]) {
            for (const entry of [...books, ...articles]) for (const name of names(entry)) if (!entries.has(wikiKey(name))) entries.set(wikiKey(name), entry);
        }
        screen = { wiki, body, limit, filtered, articles, books, entries };
        if (wiki.modular) showLimit();
        el('place').textContent = [wiki.modular ? '' : place(wiki.boundary || (body.page ? body : null)), modelLabel(wiki), date(wiki.created)].filter(Boolean).join(' · ');
        el('coverage').textContent = t('wikiView.howMade');
        el('read').disabled = !entries.size;
        el('links').disabled = !articles.length;
        el('index').hidden = !entries.size;
        renderIndex();
        showWriting();
        if (!entries.size) {
            conceptMap?.dispose();
            conceptMap = null;
            drawn = '';
            el('concept').hidden = true;
            el('columns').hidden = false;
            article.replaceChildren(node('p', t('wikiView.nothingOpen'), 'wiki-empty-filter'),
                button(t('wikiView.showAll'), () => { viewMode.value = 'nonfiction'; viewMode.onchange(); }));
            return;
        }
        if (params) {
            const asked = entryOf(params.get('title') || '')?.title || '';
            onMap = params.get('view') === 'links';
            if (onMap) mapSubject = asked;
            subject = asked;
        }
        subject = entryOf(subject)?.title || '';
        if (!subject) {
            const weights = conceptWeights(articles, conceptTies(articles));
            subject = articles.reduce((top, entry) => (!top || weights.get(entry.id) > weights.get(top.id) ? entry : top), null)?.title || books[0].title;
        }
        setView(onMap && !!articles.length);
    }

    /** How far a job that writes pages has come, over all its books. */
    const stepOf = job => (job ? (job.book || 0) * 1e6 + (job.done || 0) : 0);

    /** The same wiki again: with the pages and pictures that came since, and with the volumes the limit takes in by now. */
    async function refetch() {
        const { wiki, body } = screen, mine = ++asking;
        fetched = { at: Date.now(), step: stepOf(work.pages()) };
        for await (const { wiki: next } of send('wiki', 'saved', { bookId: body.bookId, versionId: wiki.id, all: viewMode.value === 'nonfiction' }, session.signal)) {
            if (next && mine === asking) renderWiki(next, body);
        }
    }

    /** Whether a book's pages and pictures show in the wiki on the screen. */
    const holds = bookId => bookId === screen.body.bookId || !!(screen.wiki.series && screen.wiki.books.some(book => book.bookId === bookId));

    /** The server went on writing or drawing. */
    function onWork(before) {
        showWriting();
        if (!screen) return;
        const now = work.pages(), writing = job => !!job?.running && holds(job.bookId);
        const written = writing(before.pages) && (!writing(now) || (stepOf(now) > fetched.step && Date.now() - fetched.at > REFETCH_EVERY));
        // One by one, the next is begun as soon as an entry is written.
        const answered = before.asked?.some(item => !work.asked().some(({ versionId, title }) => versionId === item.versionId && title === item.title));
        const pictured = before.pictures.some(({ bookId, title, error }) => holds(bookId) && !error && !work.picture(bookId, title));
        // What a session puts right is in the wiki at once.
        const was = before.remark, is = work.remark(), amended = holds((is || was)?.bookId)
            && ((is?.changed.length || 0) > (was?.changed.length || 0) || (was?.running && !is?.running));
        if (written || answered || pictured || amended) refetch().catch(() => { /* the next change asks again */ });
        else if (!onMap && entryOf(subject)) showSubject();
    }

    /** Who writes the pages of a wiki: the model that read the book, as long as its account is linked, for another
     *  one may cost many times as much; else the one chosen in the settings. */
    function writerOf({ provider: id, model: by }) {
        const own = linkedAccounts.find(account => account.id === id && account.linked);
        return own?.models?.some(({ id: known }) => known === by) ? { provider: id, model: by } : { provider: provider.value, model: model.value };
    }

    /** The one picked beside the button for the pages that are missing, else `writerOf`: a wiki that stopped at the
     *  limit of one account goes on with another. */
    function pageWriterOf(wiki) {
        const picked = chosenWriter && linkedAccounts.find(({ id, linked }) => linked && id === chosenWriter.provider);
        return picked?.models?.some(({ id }) => id === chosenWriter.model) ? chosenWriter : writerOf(wiki);
    }

    function fillWriters(writer) {
        const select = el('writing-model'), accounts = writer ? linkedAccounts.filter(({ linked, models }) => linked && models?.length) : [];
        const valueOf = ({ provider: id, model: by }) => JSON.stringify([id, by]);
        el('writing-by').hidden = !accounts.length;
        // Rebuilt only for another list: progress is drawn while the menu may be open.
        const list = JSON.stringify(accounts.map(({ id, name, models }) => [id, name, models.map(({ id: by, name: called }) => [by, called])]));
        if (select.dataset.list !== list) {
            select.dataset.list = list;
            select.replaceChildren(...accounts.map(({ id, name, models }) => {
                const group = document.createElement('optgroup');
                group.label = name;
                group.append(...models.map(({ id: by, name: called }) => new Option(called, valueOf({ provider: id, model: by }))));
                return group;
            }));
        }
        if (writer) select.value = valueOf(writer);
        select.onchange = () => {
            const [id, by] = JSON.parse(select.value);
            chosenWriter = { provider: id, model: by };
            showWriting();
        };
    }

    /** What stands beside the tabs: how the writing of pages goes, or that some are missing. */
    function writingState() {
        if (!screen?.wiki.modular || (several(screen.wiki) && !screen.wiki.series)) return null;
        const { wiki, body: { bookId } } = screen, job = work.pages();
        const count = job?.total ? `${job.books > 1 ? ' · ' + t('wikiView.bookOfJob', { n: job.book, total: job.books }) : ''} · ${job.done}/${job.total}${job.timeLeft ? ' · ' + timeLeftText(job.timeLeft) : ''}` : '…';
        if (job?.running && holds(job.bookId)) return { text: t('wikiView.writing') + count, label: t('wiki.stop'), act: work.halt };
        const subjects = wiki.groups.flatMap(({ articles }) => articles);
        const { missing, written } = wiki.series ? wiki.pageCount : { missing: subjects.filter(({ page }) => !page).length, written: subjects.filter(({ page }) => page).length };
        // What a remark leaves to write is written by itself once it is seen to.
        if (!missing || work.remark()?.running) return null;
        if (job?.running) return { text: t('wikiView.writingOther', { title: job.title }) + count };
        if (!ready) return null;
        const none = !written;
        const text = (job && holds(job.bookId) && job.error) || (none
            ? t('wikiView.onlyNotes') : t('wikiView.pagesMissing', { count: missing }));
        const writer = pageWriterOf(wiki);
        if (!writer.provider) return { text, label: t(provider.options.length ? 'wikiView.chooseAccount' : 'wiki.connectAccount'), act: provider.options.length ? edit : connect };
        return {
            text, writer, label: t(none ? 'wikiView.writePages' : 'wikiView.writeRest'),
            act: () => work.write(bookId, { versionId: wiki.id, ...writer })
        };
    }

    function showWriting() {
        remark.draw();
        const state = writingState(), run = el('writing-run'), note = el('writing-note');
        el('writing').hidden = !state;
        if (!state) return;
        fillWriters(state.writer);
        note.textContent = state.text;
        el('writing-watch').hidden = !work.pages()?.running;
        run.hidden = !state.act;
        run.textContent = state.label || '';
        run.onclick = async () => {
            run.disabled = true;
            try { await state.act(); }
            catch (error) { note.textContent = error.message; }
            finally { run.disabled = false; }
        };
    }

    function show(wiki, body, params) {
        clearResult();
        form.hidden = el('saved').hidden = true;
        result.hidden = el('controls').hidden = false;
        el('heading').classList.add('is-compact');
        fetched = { at: Date.now(), step: stepOf(work.pages()) };
        const { bookId } = body;
        canRedo = !wiki.fromAtlas && !wiki.series;
        if (wiki.series) el('title').textContent = wiki.seriesName;
        else if (versions.find(v => v.id === wiki.id)?.earlier) el('title').textContent = recordOf(bookId)?.title || wiki.books?.[0]?.title || '';
        if (!versions.some(v => v.id === wiki.id)) {
            versions.unshift({
                bookId,
                id: wiki.id,
                boundary: wiki.boundary,
                provider: wiki.provider,
                model: wiki.model,
                created: wiki.created,
                modular: !!wiki.modular,
                fromAtlas: !!wiki.fromAtlas,
                kind: wiki.kind || null,
                seriesName: wiki.seriesName || '',
                memberBookIds: Array.isArray(wiki.books) ? wiki.books.map(b => b.bookId) : [bookId]
            });
            refreshBooks();
        }

        if (wiki.modular) {
            viewMode.value = wiki.kind === 'nonfiction' ? 'nonfiction' : 'fiction';
            viewSeriesStrip.replaceChildren(...(several(wiki) ? wiki.books : []).map((book, i) => {
                const item = button('', () => { moved = null; void mark(i + 1); }, 'series-seg');
                const n = volumeOf(book, i), label = () => t('wikiView.book', { n }) + ': ' + volumeName(book);
                live(item, 'textContent', () => volumeMark(n));
                live(item, 'title', label);
                return live(item, 'aria-label', label);
            }));
        }

        showSources(wiki, body);
        renderWiki(wiki, body, params);
        update();
        status.textContent = '';
    }

    /** What the wiki was made from. */
    function showSources(wiki, { bookId }) {
        const volumes = new Map((wiki.volumes || []).map(v => [v.volume, v.url]));
        const refs = el('citations');
        refs.replaceChildren();
        if (wiki.fromAtlas) {
            refs.append(node('p', t('wikiView.sourcesMap')),
                button(t('wikiView.seeOnLibraryMap'), () => {
                    history.replaceState(null, '', '/wiki?library&book=' + encodeURIComponent(bookId));
                    choose('library');
                }, 'wiki-back'));
        } else if (wiki.modular && Array.isArray(wiki.books) && wiki.books.length) {
            refs.append(node('p', wiki.series
                ? t('wikiView.sourcesSeries')
                : t('wikiView.sourcesBooks', { count: wiki.books.length, pages: wiki.pages || 0 }) +
                    (wiki.sampled ? ' ' + t('wikiView.sampledBooks') : '')));
            for (const b of wiki.books) {
                refs.append(citation((b.volume != null ? t('wikiView.volume', { n: b.volume }) + ' · ' : '') + b.title, '/book/' + b.bookId + '?from=wiki'));
            }
        } else {
            refs.append(node('p', wiki.pages ? t('wikiView.sourcesPages', { count: wiki.pages }) + (wiki.sampled ? ' ' + t('wikiView.sampled') : '')
                : t('wikiView.sourcesNone')));
        }
        if (volumes.size) {
            refs.append(node('p', t('wikiView.sourcesShop', { count: volumes.size })));
            for (const n of volumes.keys()) refs.append(citation(t('wikiView.volume', { n }) + ' ↗', volumes.get(n), true));
        }
    }

    const moveLimit = () => { if (screen?.wiki.modular) renderWiki(screen.wiki, screen.body); };
    /** The first `count` volumes of the series are read, the later ones are not. */
    async function mark(count) {
        const { wiki } = screen, saved = markRead(wiki.books.map(({ bookId }) => recordOf(bookId)), count);
        moveLimit();
        try {
            if (await saved && screen?.wiki.id === wiki.id && heldBack()) await refetch();
        } catch (error) {
            if (screen?.wiki.id !== wiki.id) return;
            moveLimit();
            filterSummary.textContent = error.message;
        }
    }
    /** The limit within the volume it stands in, for as long as the wiki is open. */
    function pull(place) {
        const { index } = screen.limit;
        moved = { index, place, read: moved ? moved.read : !!recordOf(screen.wiki.books?.[index]?.bookId)?.finishedAt };
        moveLimit();
    }
    /** A volume that was called read is not while its end is out of sight, and is again once it is back. */
    function settle() {
        const { wiki, limit: { index, whole } } = screen;
        if (several(wiki) && moved?.read && whole === !recordOf(wiki.books[index].bookId)?.finishedAt) void mark(whole ? index + 1 : index);
    }
    /** Back to where the reader is in the books themselves. */
    viewReset.onclick = () => {
        moved = null;
        if (several(screen.wiki)) void mark(0);
        else moveLimit();
    };
    viewSlider.oninput = () => pull(Number(viewSlider.value));
    viewSlider.onchange = settle;
    viewPage.onchange = () => { pull(Number(viewPage.value) || 1); settle(); };
    viewMode.onchange = () => {
        moveLimit();
        if (heldBack()) refetch().catch(error => { filterSummary.textContent = error.message; });
    };

    async function submit(refresh) {
        if (!selection || operation || !form.reportValidity()) return;
        const { book } = selection;
        const controller = operation = new AbortController();
        const { signal } = controller;
        const body = {
            modular: true,
            bookId: book.id,
            model: model.value,
            page: isPdfBook(book) ? (Number(page.value) || 1) : 1,
            kindHint: kindSelect.value || 'auto',
            language: languageSelect?.value || outputLanguage(),
            contextMode: contextModeSelect?.value || 'stateless',
            totalPages: book.readerPosition?.totalPages || null
        };
        update();
        const progressBox = el('progress');
        progressBox.dataset.error = 'false';
        try {
            say(() => t('wikiView.searching'));
            progressBox.scrollIntoView({ block: 'nearest' });
            if (!refresh) {
                for await (const event of send('wiki', 'saved', body, signal)) {
                    signal.throwIfAborted();
                    if (event.wiki) return show(event.wiki, body);
                }
            }
            if (!provider.value) throw new Error(t(provider.options.length ? 'wikiView.noRecordChoose' : 'wikiView.noRecordConnect'));
            say(() => t('wikiView.checkingAccount'));
            for await (const event of send(provider.value, 'wiki', body, signal)) {
                signal.throwIfAborted();
                if (event.status) status.textContent = event.status;
                if (event.wiki) show(event.wiki, body);
            }
        } catch (error) {
            if (!signal.aborted) {
                progressBox.dataset.error = 'true';
                status.textContent = error.message;
                progressBox.scrollIntoView({ block: 'nearest' });
            }
        } finally {
            if (operation === controller) { operation = null; update(); }
        }
    }

    function edit() {
        clearResult();
        history.replaceState(null, '', '/wiki');
        renderVersions();
        form.hidden = false;
        status.textContent = '';
        update();
        (el('versions').querySelector('button') || (!pageLabel?.hidden ? page : el('create'))).focus();
    }

    form.onsubmit = e => { e.preventDefault(); void submit(false); };
    form.oninput = () => { status.textContent = ''; update(); };
    search.oninput = renderList;
    provider.onchange = () => fillModels(model, linkedAccounts.find(a => a.id === provider.value));
    el('library').onclick = () => choose('library');
    mobile.onchange = () => choose(mobile.value);
    el('connect').onclick = connect;
    el('change').onclick = edit;
    el('redo').onclick = () => { edit(); void submit(true); };
    el('cancel').onclick = () => { stop(); update(); };
    el('read').onclick = () => setView(false);
    el('links').onclick = () => setView(true);
    jump.onchange = () => openSubject(jump.value);
    indexFilter.oninput = filterIndex;

    function mode(wiki) {
        view.hidden = !wiki;
        library.classList.toggle('wiki-mode', wiki);
    }

    return {
        setBooks, setAccounts, visible: () => !view.hidden,
        open() {
            mode(true);
            const { signal } = session = new AbortController();
            form.hidden = el('heading').hidden = el('empty').hidden = true;
            work.start();
            void loadVersions(signal);
            accounts(signal).then(list => { if (!signal.aborted) setAccounts(list); }).catch(error => {
                if (!signal.aborted) { setAccounts([]); status.textContent = error.message; }
            });
        },
        close() {
            if (!session) return;
            session.abort();
            session = null;
            stop();
            mode(false);
            clearResult();
            work.stop();
            atlas.close();
            atlas.setAccounts([]);
            linkedAccounts = [];
            selection = null;
            items = [];
            versions = [];
            archiveReady = booksReady = false;
            renderVersions();
            ready = false;
            search.value = '';
            for (const n of [books, mobile, provider, el('title'), el('cover')]) n.replaceChildren();
        }
    };
}
