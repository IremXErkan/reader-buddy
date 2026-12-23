// Put into a page when its reading is first asked for (background.js). The player is an ES module imported from the
// extension; the speed and voices chosen are kept in the extension's storage, the same on every site.
globalThis.readerSpeech ||= (() => {
    // A PDF's text takes the place of the browser's viewer first (pdf-page.js): that clears the page's listeners.
    const pdf = import(chrome.runtime.getURL('pdf-page.js')).then(({ showPdf }) => showPdf(document));
    const player = Promise.all([import(chrome.runtime.getURL('player.js')), chrome.storage.local.get(null), pdf])
        // (The server's address and sign-in stay out of the page: only the speech page uses them, through background.js.)
        .then(([{ createPlayer }, { server, ...saved }]) => createPlayer({
            storage: {
                getItem: key => saved[key] ?? null,
                setItem: (key, value) => {
                    saved[key] = String(value);
                    chrome.storage.local.set({ [key]: String(value) });
                }
            }
        }));
    // A player that could not be made is made again at the next press.
    player.catch(() => { delete globalThis.readerSpeech; });
    return command => player.then(run => run(command));
})();
