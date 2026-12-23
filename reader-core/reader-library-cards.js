// The library's cards and their order: last read, last added, by name, or the reader's own order (cards are dragged with
// the mouse, a finger or a pen). The order belongs to the account; settings(), the device's settings object as it is now,
// keeps a copy of it.
import { localeTag, t } from '../frontend/src/i18n/index.js';
import { foldQuery } from './reader-search.js';
import { groupLibrarySeries } from './wiki-sources.js';

const readingPercent = book => Math.max(0, Math.min(100, Number(book.progress) || 0));

export function libraryFileName(book) {
    if (book.originalFileName) return book.originalFileName;
    const stored = book.fileName || '';
    const prefix = book.id + '_';
    return stored.startsWith(prefix) ? stored.slice(prefix.length) : stored;
}

export function librarySearchText(value) {
    return foldQuery(String(value ?? '').replace(/[_\p{Pd}]+/gu, ' '));
}

export function latestReadingBook(books) {
    const lastRead = book => Number(book.positionUpdatedAt) || Number(book.addedAt) || 0;
    return books.reduce((latest, book) => {
        const percent = readingPercent(book);
        if (percent >= 100 || !(percent > 0 || book.pageIndex > 1)) return latest;
        if (!latest) return book;
        const order = lastRead(book) - lastRead(latest);
        return order > 0 || (order === 0 && book.id < latest.id) ? book : latest;
    }, null);
}

function bookCover(book, url) {
    const fallback = document.createElement('span');
    fallback.className = 'book-cover book-cover-placeholder';
    fallback.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.textContent = book.title;
    fallback.append(title);
    if (!url) return fallback;

    const image = document.createElement('img');
    image.className = 'book-cover';
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => image.replaceWith(fallback), { once: true });
    image.src = url;
    return image;
}

function progressIndicator(book) {
    const percent = Math.round(readingPercent(book));
    const progress = document.createElement('span');
    progress.className = 'book-progress-text';
    progress.textContent = t('cards.read', { percent });
    const track = document.createElement('span');
    track.className = 'book-progress-track';
    track.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    fill.className = 'book-progress-fill';
    fill.style.width = percent + '%';
    track.append(fill);
    return [progress, track];
}

export function createLibraryCards({ platform, grid, sortSelect, settings, storeSettings, rerender, notify, openBook, deleteBook, resetProgress,
    loadLibrary, openBookEdit, isPdfBook, textLayerControls }) {
    function sortLibrary(books) {
        const mode = settings().librarySort || 'recent';
        sortSelect.value = mode;
        if (mode === 'title') return books.sort((a, b) => a.title.localeCompare(b.title, localeTag(), {numeric: true, sensitivity: 'base'}));
        if (mode === 'added') return books.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        if (mode === 'custom') {
            // Books added since the order was saved come first, newest first.
            const rank = new Map((settings().libraryOrder || []).map((id, index) => [id, index]));
            return books.sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1) || (b.addedAt || 0) - (a.addedAt || 0));
        }
        return books.sort((a, b) => (b.positionUpdatedAt || b.addedAt || 0) - (a.positionUpdatedAt || a.addedAt || 0));
    }
    const cardsInOrder = () => [...grid.querySelectorAll('.book-card')];
    const orderNow = () => cardsInOrder().map(card => card.dataset.bookId);
    let orderChanges = 0, orderSaving = Promise.resolve();
    function storeOrder(librarySort, libraryOrder) {
        Object.assign(settings(), { librarySort, libraryOrder });
        storeSettings();
        if (!platform.saveOrder) return;
        orderChanges++;
        const owner = platform.ownerKey();
        orderSaving = orderSaving.then(async () => {
            if (platform.ownerKey() === owner) await platform.saveOrder({ librarySort, libraryOrder });
        }).catch(() => notify(t('cards.orderNotSynced')));
    }
    /** Asks for the account's order. The returned function puts it in the settings, unless it was changed here meanwhile;
     *  an account without one gets the order this browser already had for its books. */
    async function accountOrder() {
        await orderSaving;
        const changes = orderChanges, saved = await platform.loadOrder?.().catch(() => null);
        return books => {
            if (!saved || changes !== orderChanges) return;
            const { librarySort, libraryOrder } = settings();
            if (saved.librarySort) {
                Object.assign(settings(), { librarySort: saved.librarySort, libraryOrder: saved.libraryOrder });
                storeSettings();
            } else if (librarySort === 'custom' && libraryOrder?.some(id => books.some(book => book.id === id))) {
                storeOrder(librarySort, libraryOrder);
            }
        };
    }
    function useSort(mode, order = settings().libraryOrder) {
        storeOrder(mode, order);
        rerender();
    }
    sortSelect.addEventListener('change', () => {
        const previous = settings().librarySort || 'recent';
        const saved = settings().libraryOrder;
        useSort(sortSelect.value, saved || (sortSelect.value === 'custom' ? orderNow() : undefined));
        if (previous === 'custom') notify(t('cards.orderKept'), t('cards.backToOrder'), () => useSort('custom'));
        else notify(sortSelect.value === 'custom' && !saved ? t('cards.dragHint') : '');
    });
    // Moving a book in any order makes what is on the screen the reader's own order, undo brings the old one back.
    function saveOrder(previousOrder) {
        const order = orderNow();
        if (order.join() === previousOrder.join()) return;
        const before = { mode: settings().librarySort || 'recent', order: settings().libraryOrder };
        sortSelect.value = grid.dataset.sort = 'custom';
        storeOrder('custom', order);
        notify(t(before.mode === 'custom' ? 'cards.orderSaved' : 'cards.orderSwitched'), t('common.undo'),
            () => useSort(before.mode, before.order));
    }

    const calm = matchMedia('(prefers-reduced-motion: reduce)');
    const glide = (element, from, to = 'none') => calm.matches ? null
        : element.animate([{ transform: from }, { transform: to }], { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    // Neighbours slide to their new places instead of jumping.
    function place(card, over) {
        const shown = cardsInOrder().filter(item => !item.hidden && item !== card);
        const was = shown.map(item => [item.offsetLeft, item.offsetTop]);
        over[card.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING ? 'after' : 'before'](card);
        shown.forEach((item, index) => {
            const x = was[index][0] - item.offsetLeft, y = was[index][1] - item.offsetTop;
            if (x || y) glide(item, `translate(${x}px, ${y}px)`);
        });
    }

    // The whole card is the handle: a mouse drags it after a few pixels, a finger or pen after a short hold (a quick
    // swipe still scrolls). Escape puts the book back.
    let dragging = false;
    grid.addEventListener('dragstart', event => event.preventDefault());
    for (const type of ['touchmove', 'touchend']) {
        grid.addEventListener(type, event => { if (dragging && event.cancelable) event.preventDefault(); }, { passive: false });
    }
    grid.addEventListener('contextmenu', event => { if (dragging) event.preventDefault(); });
    function dragCard(event, card) {
        if (event.button !== 0 || !event.isPrimary || grid.dataset.view === 'series' ||
            event.target.closest('.book-card-tools, .book-progress-reset, .book-text-toggle, .book-text-menu')) return;
        const pointer = event.pointerId, touch = event.pointerType !== 'mouse';
        const start = { x: event.clientX, y: event.clientY };
        let at = start, ghost = null, origin = null, children = null, order = null, frame = 0;
        const hold = touch ? setTimeout(lift, 320) : 0;
        const listeners = { pointermove: move, pointerup: drop, pointercancel: cancel, keydown: escape };
        for (const [type, listener] of Object.entries(listeners)) window.addEventListener(type, listener);

        function lift() {
            const cover = card.querySelector('.book-cover');
            origin = cover.getBoundingClientRect();
            children = [...grid.children];
            order = orderNow();
            ghost = cover.cloneNode(true);
            ghost.classList.add('book-drag-ghost');
            // A cover without a picture has its colour from its place in the grid.
            const { backgroundColor, borderInlineStartColor } = getComputedStyle(cover);
            Object.assign(ghost.style, { backgroundColor, borderInlineStartColor, left: origin.left + 'px', top: origin.top + 'px', width: origin.width + 'px', height: origin.height + 'px' });
            grid.parentElement.append(ghost);
            card.classList.add('dragging');
            document.documentElement.classList.add('library-dragging');
            dragging = true;
            follow();
        }
        function aim() {
            ghost.style.transform = `translate(${at.x - start.x}px, ${at.y - start.y}px) scale(1.04)`;
            const box = grid.getBoundingClientRect(), x = at.x - box.left + grid.offsetLeft, y = at.y - box.top + grid.offsetTop;
            const over = cardsInOrder().find(item => !item.hidden && x >= item.offsetLeft && x < item.offsetLeft + item.offsetWidth &&
                y >= item.offsetTop && y < item.offsetTop + item.offsetHeight);
            if (over && over !== card) place(card, over);
        }
        function follow() {
            aim();
            // Holding a book near the top or bottom edge scrolls the library.
            const edge = 70, pull = at.y < edge ? at.y - edge : Math.max(0, at.y - innerHeight + edge);
            if (pull) scrollBy(0, pull / 5);
            frame = requestAnimationFrame(follow);
        }
        function move(moveEvent) {
            if (moveEvent.pointerId !== pointer) return;
            at = { x: moveEvent.clientX, y: moveEvent.clientY };
            if (ghost) return;
            const far = Math.hypot(at.x - start.x, at.y - start.y);
            if (touch && far > 10) release();
            else if (!touch && far > 6) lift();
        }
        function release() {
            clearTimeout(hold);
            cancelAnimationFrame(frame);
            for (const [type, listener] of Object.entries(listeners)) window.removeEventListener(type, listener);
        }
        function settle() {
            release();
            if (!ghost) return false;
            document.documentElement.classList.remove('library-dragging');
            const rect = card.querySelector('.book-cover').getBoundingClientRect();
            const landing = glide(ghost, ghost.style.transform, `translate(${rect.left - origin.left}px, ${rect.top - origin.top}px)`);
            setTimeout(() => { ghost.remove(); card.classList.remove('dragging'); }, landing ? 170 : 0);
            // The click that ends a drag over a card does not open that book.
            const swallow = click => { click.stopPropagation(); click.preventDefault(); };
            window.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => { dragging = false; window.removeEventListener('click', swallow, true); }, 0);
            return true;
        }
        function drop(upEvent) {
            if (upEvent.pointerId !== pointer) return;
            if (ghost) {
                at = { x: upEvent.clientX, y: upEvent.clientY };
                aim();
            }
            if (settle()) saveOrder(order);
        }
        function cancel(cancelEvent) {
            if (cancelEvent && cancelEvent.pointerId !== pointer) return;
            if (ghost) grid.replaceChildren(...children);
            settle();
        }
        function escape(keyEvent) {
            if (keyEvent.key === 'Escape' && ghost) cancel();
        }
    }
    // Shift with an arrow key moves the focused book one place.
    function moveByKey(event, card) {
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
        if (!step || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || grid.dataset.view === 'series') return;
        event.preventDefault();
        const shown = cardsInOrder().filter(item => !item.hidden), over = shown[shown.indexOf(card) + step];
        if (!over) return;
        const order = orderNow();
        place(card, over);
        event.currentTarget.focus();
        saveOrder(order);
    }

    // Series side by side in volume order, the rest after them. The chosen order decides which series comes first.
    function seriesCards(books, cards) {
        const rank = new Map(books.map((book, index) => [book.id, index]));
        const first = group => Math.min(...group.books.map(item => rank.get(item.bookId)));
        const series = groupLibrarySeries(books).sort((a, b) => first(a) - first(b));
        const grouped = new Set(series.flatMap(group => group.books.map(item => item.bookId)));
        const rest = books.filter(book => !grouped.has(book.id)).map(book => ({ bookId: book.id }));
        const groups = [...series, ...(rest.length ? [{ key: '', name: t(series.length ? 'cards.otherBooks' : 'cards.noSeries'), books: rest }] : [])];
        return groups.flatMap(group => {
            const heading = document.createElement('h2');
            heading.className = 'library-series';
            heading.dataset.series = group.key;
            const name = document.createElement('span'), count = document.createElement('span');
            name.textContent = group.name;
            heading.append(name, count);
            return [heading, ...group.books.map(item => {
                const card = cards.get(item.bookId);
                card.dataset.series = group.key;
                return card;
            })];
        });
    }

    function libraryCard(book, coverUrl, typeLabel) {
        const card = document.createElement('div');
        card.className = 'book-card';
        card.dataset.bookId = book.id;
        card.dataset.libraryType = typeLabel ? book.libraryType : '';
        card.dataset.libraryShelf = book.libraryShelfId || '';
        if (book.libraryToRead) card.dataset.toRead = '';
        const fileName = libraryFileName(book);
        card.dataset.librarySearch = librarySearchText(`${book.title} ${fileName}`);
        card.addEventListener('pointerdown', event => dragCard(event, card));
        card.addEventListener('click', () => openBook(book.id));
        const bookButton = document.createElement('button');
        bookButton.type = 'button';
        bookButton.className = 'book-open';
        bookButton.setAttribute('aria-label', book.title);
        bookButton.setAttribute('aria-keyshortcuts', 'Shift+ArrowLeft Shift+ArrowRight');
        bookButton.addEventListener('keydown', event => moveByKey(event, card));
        bookButton.append(bookCover(book, coverUrl));
        const info = document.createElement('span');
        info.className = 'book-info';
        const title = document.createElement('span');
        title.className = 'book-title';
        title.textContent = book.title;
        title.title = book.title;
        info.append(title);
        if (fileName) {
            const file = document.createElement('span');
            file.className = 'book-file-name';
            file.textContent = fileName;
            file.title = fileName;
            info.append(file);
        }
        if (typeLabel) {
            const type = document.createElement('span');
            type.className = 'book-type';
            type.textContent = typeLabel;
            info.append(type);
        }
        bookButton.append(info);
        card.append(bookButton);
        if (Math.round(readingPercent(book)) > 0) {
            const progress = document.createElement('div');
            progress.className = 'book-progress';
            const reset = document.createElement('button');
            reset.type = 'button';
            reset.className = 'book-progress-reset';
            reset.title = t('cards.resetProgress');
            reset.setAttribute('aria-label', t('cards.resetProgressNamed', { title: book.title }));
            reset.innerHTML = '<i class="fa-solid fa-arrow-rotate-left" aria-hidden="true"></i>';
            reset.addEventListener('click', event => {
                event.stopPropagation();
                void resetProgress(book);
            });
            progress.append(...progressIndicator(book), reset);
            card.append(progress);
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'delete-book-icon';
        remove.title = t('cards.delete');
        remove.setAttribute('aria-label', t('cards.deleteNamed', { title: book.title }));
        remove.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i>';
        remove.addEventListener('click', async event => {
            event.stopPropagation();
            if (await deleteBook(book)) await loadLibrary();
        });
        const tools = document.createElement('div');
        tools.className = 'book-card-tools';
        card.append(tools);
        if (platform.updateBook) {
            const edit = document.createElement('button');
            edit.type = 'button';
            edit.className = 'edit-book-icon';
            edit.title = t('cards.edit');
            edit.setAttribute('aria-label', t('cards.editNamed', { title: book.title }));
            edit.innerHTML = '<i class="fa-solid fa-ellipsis" aria-hidden="true"></i>';
            edit.addEventListener('click', event => {
                event.stopPropagation();
                openBookEdit(book, coverUrl);
            });
            tools.append(edit);
        }
        tools.append(remove);
        if (platform.textLayer && isPdfBook(book)) {
            const [toggle, menu] = textLayerControls(book);
            tools.prepend(toggle);
            card.append(menu);
        }
        return card;
    }
    function resumeCard(book, coverUrl) {
        const info = document.createElement('div');
        info.className = 'library-resume-info';
        const heading = document.createElement('h2');
        heading.id = 'library-resume-title';
        heading.textContent = t('cards.resume');
        const title = document.createElement('p');
        title.className = 'library-resume-name';
        title.textContent = book.title;
        info.append(heading, title);
        if (Math.round(readingPercent(book)) > 0) info.append(...progressIndicator(book));
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'library-primary';
        button.textContent = t('cards.resumeOpen');
        button.setAttribute('aria-describedby', 'library-resume-title');
        button.addEventListener('click', () => openBook(book.id));
        return [bookCover(book, coverUrl), info, button];
    }
    return { sortLibrary, accountOrder, libraryCard, seriesCards, resumeCard };
}
