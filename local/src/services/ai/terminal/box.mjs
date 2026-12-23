// One shell command over a reader's books, in a process of its own (terminal.service starts it with Node's permission
// model, so that it may read the given folders and nothing else). just-bash brings the commands: no program of the
// machine runs, there is no network, and what a command writes stays in memory.
import { readdir } from 'node:fs/promises';
import { Bash, InMemoryFs, MountableFs, OverlayFs } from 'just-bash';

const MEMORY = 64 * 1024 * 1024;

let input = '';
for await (const part of process.stdin) input += part;
const { command, books, visible, notes, catalog, seconds, head, tail } = JSON.parse(input);

const files = new MountableFs({ base: new InMemoryFs({ '/library/_catalog.md': catalog, '/tmp/.keep': '' }) });
const mount = (at, root) => {
    const folder = new OverlayFs({ root, mountPoint: '/', maxMemoryBytes: MEMORY });
    files.mount(at, folder);
    return folder;
};

const shelf = mount('/library/books', books), allowed = new Set(visible);
for (const name of await readdir(books)) if (!allowed.has(name)) await shelf.rm('/' + name, { recursive: true });
if (notes) {
    const vault = mount('/library/notes', notes);
    for (const name of await readdir(notes)) if (name.startsWith('.')) await vault.rm('/' + name, { recursive: true });
}

const shell = new Bash({ fs: files, cwd: '/library', executionLimits: { maxExecutionTimeMs: seconds * 1000, maxFileSystemBytes: MEMORY } });
const { stdout, stderr, exitCode } = await shell.exec(command);
/** The beginning and the end of a long output, cut at line ends. */
const short = text => text.length <= head + tail ? text : text.slice(0, text.lastIndexOf('\n', head) + 1 || head)
    + `[… ${text.length - head - tail} characters left out; narrow the command or count with wc -l …]\n`
    + text.slice(text.indexOf('\n', text.length - tail) + 1 || text.length - tail);
process.stdout.write(JSON.stringify({ output: short(stdout), errors: short(stderr), exitCode }));
