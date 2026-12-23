// The writing of wiki pages, the drawing of their pictures and what a reader has put right run on the server for minutes.
// This asks how they stand while the wiki is open and keeps the pictures that were fetched.

import { t } from '../frontend/src/i18n/index.js';

const ASK_EVERY = 4000;

/** How long a job still takes. The nearest round figure, so that it does not jump with every look at the server. */
export function timeLeftText({ ms, ocr }) {
    if (ms === null) return t('atlas.timeUnknown');
    const exact = ms / 60000;
    const minutes = exact < 10 ? Math.ceil(exact) : exact < 60 ? Math.round(exact / 5) * 5 : Math.round(exact / 10) * 10;
    const time = minutes < 60 ? t('atlas.minutes', { count: minutes })
        : [t('atlas.hours', { count: Math.floor(minutes / 60) }), minutes % 60 && t('atlas.minutes', { count: minutes % 60 })].filter(Boolean).join(' ');
    return t(ocr ? 'atlas.timeLeftOcr' : 'atlas.timeLeft', { time });
}

/** What the reader says they have read of a series. It holds at once and is saved behind it, one choice after another; of
 *  several quick ones only the last. */
export function createFinishedMarks(save) {
    const saved = new WeakMap();
    let saving = Promise.resolve(), newest = 0;
    /** The first `count` of `books` are read, the later ones are not. They are the records of the library, undefined for a
     *  volume it does not have. Resolves to false if another choice came in between; a failure brings back what is saved. */
    return async function mark(books, count) {
        const mine = ++newest, now = Date.now();
        const known = books.flatMap((book, i) => (book ? [{ book, at: i < count ? now : null }] : []));
        for (const { book, at } of known) {
            if (!saved.has(book)) saved.set(book, book.finishedAt);
            book.finishedAt = at;
        }
        const ids = read => known.filter(({ at }) => !!at === read).map(({ book }) => book.id);
        saving = saving.catch(() => {}).then(async () => {
            if (mine !== newest) return;
            await save(ids(true), ids(false));
            for (const { book, at } of known) saved.set(book, at);
        });
        try { await saving; }
        catch (error) {
            if (mine !== newest) return false;
            for (const { book } of known) book.finishedAt = saved.get(book);
            throw error;
        }
        return mine === newest;
    };
}

export function createWikiWork({ service, onChange }) {
    const idle = { pages: null, asked: [], pictures: [], remark: null };
    let state = idle, open = false, timer = null, epoch = 0;
    const urls = new Map();
    const busy = () => !!(state.pages?.running || state.remark?.running) || state.pictures.some(({ error }) => !error);

    function take(next, asked) {
        if (!open || asked !== epoch) return;
        const before = state;
        state = next;
        clearTimeout(timer);
        if (busy()) timer = setTimeout(refresh, ASK_EVERY);
        onChange(before);
    }
    async function ask(call) {
        const asked = ++epoch;
        take(await call(), asked);
    }
    async function refresh() {
        try { await ask(() => service.work()); }
        // The server may be starting again; what runs there goes on being asked for.
        catch { if (open && busy()) timer = setTimeout(refresh, ASK_EVERY * 3); }
    }

    return {
        refresh,
        pages: () => state.pages,
        /** The entries whose pages were asked for one by one, the one being written first: [{ versionId, title }]. */
        asked: () => state.asked || [],
        /** What the reader last said is missing or wrong, and what has come of it. */
        remark: () => state.remark,
        picture: (bookId, title) => state.pictures.find(item => item.bookId === bookId && item.title === title) || null,
        write: (bookId, body) => ask(() => service.write(bookId, body)),
        halt: () => ask(() => service.stop()),
        draw: (bookId, body) => ask(() => service.draw(bookId, body)),
        amend: (bookId, body) => ask(() => service.remark(bookId, body)),
        dropRemark: () => ask(() => service.dropRemark()),
        remove: (bookId, title) => service.removePicture(bookId, title),
        /** A picture as an object URL; `created` tells a new drawing from the one before it. */
        url(bookId, title, created) {
            const key = [bookId, title, created].join('\n');
            if (!urls.has(key)) {
                const loading = service.picture(bookId, title).then(blob => URL.createObjectURL(blob));
                loading.catch(() => urls.delete(key));
                urls.set(key, loading);
            }
            return urls.get(key);
        },
        start() { open = true; void refresh(); },
        stop() {
            open = false;
            epoch++;
            clearTimeout(timer);
            state = idle;
            for (const loading of urls.values()) loading.then(URL.revokeObjectURL, () => {});
            urls.clear();
        }
    };
}
