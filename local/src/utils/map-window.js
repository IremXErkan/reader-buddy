'use strict';

/** Ordered results with at most `size` items open. The first failure stops new items, lets open ones settle
 *  (their finished model calls stay saved) and is then thrown. */
async function mapWindow(items, size, start, onFail) {
    const results = new Array(items.length);
    let cursor = 0, failure = null;
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
        while (!failure && cursor < items.length) {
            const index = cursor++;
            try { results[index] = await start(items[index]); }
            catch (error) {
                if (!failure) { failure = { error }; onFail?.(); }
            }
        }
    }));
    if (failure) throw failure.error;
    return results;
}

module.exports = { mapWindow };
