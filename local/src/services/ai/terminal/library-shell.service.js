'use strict';

const { stat } = require('node:fs/promises');
const path = require('node:path');
const { createBookWorkspace, workspaceFileName } = require('../chat/tools-workspace.service');
const { runCommand } = require('./terminal.service');
const { userAiPaths } = require('../registry.service');

const DESCRIPTION = 'Run a bash command over this reader\'s whole library, as in a terminal. The working directory is /library: '
    + 'books/*.txt (the full text of each book), _catalog.md (which file is which book, its series and volume)';
const HOW = 'grep, rg, sed, awk, sort, uniq, wc, head, tail, find, cat, jq and pipes work, so one command can count, compare and filter '
    + 'across many books. The books are read-only; /tmp is yours for one command. There is no network and no other file. '
    + 'Text is wrapped at about 136 characters, so a phrase can run over a line end; a line [[SEC:n|PAGE:p|title]] opens each chapter or page. '
    + 'Prefer commands that count or filter over printing whole books.';

/** What the model is told of a finished command. */
const saidOf = ({ output, errors, exitCode }, missing = []) => [
    output.trimEnd(), errors.trim(),
    ...(exitCode > 1 ? [`[exit code ${exitCode}]`] : []),
    ...(missing.length ? [`[${missing.length} books were not searched: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''}]`] : [])
].filter(Boolean).join('\n') || '(no output)';

/** The same terminal for the wiki. While a volume is written, the later ones of its series are not in the folder: a
 *  model that knows how the story ends tells the beginning differently, whatever source it names. */
function createLibraryShell({ chatBooks, dataDir }) {
    const before = (item, { access }) => !item.access.sameSeries
        || (item.access.volume != null && access.volume != null && item.access.volume < access.volume);
    return {
        /** Brings the folder in line with the library: writes the texts that are missing, removes those of deleted books. */
        async refresh(uid) {
            const catalog = await chatBooks.buildCatalog(uid, { scopeMode: 'library' });
            const folder = await createBookWorkspace({ workspaceDir: userAiPaths(dataDir, uid).workspaceDir, chatBooks, catalog });
            await folder.prepare(folder.inspectable, null, 0);
        },
        /** About how many characters each book has, from the files that are written; books without one or without text are left out. */
        async sizes(uid) {
            const { items } = await chatBooks.buildCatalog(uid, { scopeMode: 'library' });
            const { workspaceDir } = userAiPaths(dataDir, uid);
            const found = await Promise.all(items.map(async item => [item.id,
                await stat(path.join(workspaceDir, 'books', workspaceFileName(item))).then(file => file.size, () => 0)]));
            return new Map(found.filter(([, size]) => size > 500));
        },
        forBook(uid, bookId) {
            return {
                async run(command, signal) {
                    const catalog = await chatBooks.buildCatalog(uid, { activeBookId: bookId, scopeMode: 'library' });
                    const active = catalog.items.find(item => item.active);
                    if (!active) throw new Error('This book is not in the library.');
                    const { workspaceDir } = userAiPaths(dataDir, uid);
                    const folder = await createBookWorkspace({ workspaceDir, chatBooks, catalog });
                    const shown = catalog.items.filter(item => item === active || before(item, active));
                    const missing = await folder.prepare(shown, signal);
                    return saidOf(await runCommand({ owner: workspaceDir, command, signal, ...folder.view(shown, { boundaries: false }) }), missing);
                }
            };
        }
    };
}

module.exports = { DESCRIPTION, HOW, saidOf, createLibraryShell };
