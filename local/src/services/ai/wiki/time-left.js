'use strict';

/** How long a job over several books still takes, from what is left and the pace measured in this very run. What is counted is
 *  up to the job: characters to read, or pages to write. No model is asked. Only the time in which an answer was awaited counts, so waiting for OCR does not make the reading look slow. */
function createTimeLeft({ clock = Date.now } = {}) {
    const books = new Map();    // id -> { size: how much there is or null, read, known }
    const open = new Map();     // calls being answered -> { since, chars }
    const stretches = new Map();
    let busy = 0, busySince = 0, fresh = 0, answers = 0, answerTime = 0, waits = 0, last = 1;

    const busyFor = now => busy + (open.size ? now - busySince : 0);
    function restart() {
        busy = fresh = answers = answerTime = 0;
        busySince = clock();
        for (const call of open.values()) call.since = busySince;
    }

    return {
        /** `ids` are to be read, unless they turn out to be known already. `closing` calls join the books at the end. */
        plan(ids, closing = 1) {
            for (const id of ids) books.set(id, { size: null, read: 0, known: false, ...books.get(id) });
            last = closing;
        },
        /** The text files of the library tell the length before a book is opened; `exact` once it has been. */
        size(id, chars, exact = false) {
            const book = books.get(id) || (exact ? books.set(id, { read: 0 }).get(id) : null);
            if (book && (exact || !book.known)) Object.assign(book, { size: chars, known: exact });
        },
        read(id, chars) {
            const book = books.get(id);
            if (book && chars > book.read) book.read = chars;
        },
        finished: id => void books.delete(id),
        /** A call begins; returns what to do when it ends. A stretch asked for again counts once. */
        call(key, chars = 0) {
            const now = clock(), call = { since: now, chars };
            if (!open.size) busySince = now;
            open.set(call, call);
            if (chars) stretches.set(key, chars);
            return () => {
                const end = clock();
                if (open.size === 1) busy += end - busySince;
                open.delete(call);
                answers++;
                answerTime += end - call.since;
            };
        },
        answered(id, key) {
            const chars = stretches.get(key), book = books.get(id);
            if (!chars) return;
            stretches.delete(key);
            fresh += chars;
            if (book) book.read += chars;
        },
        /** Runs `wait` while a book waits for its OCR, whose queue nobody can foresee. */
        async ocr(wait) {
            waits++;
            try { return await wait(); } finally { waits--; }
        },
        /** Another model has another pace. */
        restart,
        /** null when all is read; `ms` is null until the first answer has shown the pace. */
        left() {
            if (!books.size) return null;
            const now = clock(), ocr = waits > 0;
            if (!fresh) return { ms: null, ocr };
            const sizes = [...books.values()].flatMap(({ size }) => size ?? []);
            const usual = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : fresh;
            const mean = answerTime / answers;
            let chars = 0, begun = 0;
            for (const { size, read } of books.values()) chars += Math.max(0, (size ?? usual) - read);
            // What is being read counts by the share of its usual time that has passed.
            for (const call of open.values()) begun += call.chars * Math.min(.9, (now - call.since) / mean || 0);
            return { ms: Math.round(Math.max(0, chars - begun) * busyFor(now) / (fresh + begun) + last * mean), ocr };
        }
    };
}

module.exports = { createTimeLeft };
