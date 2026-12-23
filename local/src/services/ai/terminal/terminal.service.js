'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BOX = path.join(__dirname, 'box.mjs');
const SECONDS = 10;
const AT_ONCE = 2;
const HEAP_MB = 256;
const MAX_COMMAND = 8000;
const HEAD = 14_000, TAIL = 4_000;

/** The node_modules folder the box loads its commands from. */
const modules = () => {
    const entry = require.resolve('just-bash');
    return fs.realpathSync(entry.slice(0, entry.lastIndexOf('node_modules') + 'node_modules'.length));
};

// The site shares its few cores with these: two run at once on the whole server and one per reader, the rest waits its turn.
const waiting = [], busy = new Set();
function next() {
    while (busy.size < AT_ONCE) {
        const i = waiting.findIndex(({ owner }) => !busy.has(owner));
        if (i < 0) return;
        const { owner, start } = waiting.splice(i, 1)[0];
        busy.add(owner);
        void start().finally(() => { busy.delete(owner); next(); });
    }
}
function inTurn(owner, signal, task) {
    return new Promise((resolve, reject) => {
        const stop = () => {
            const i = waiting.indexOf(item);
            if (i >= 0) { waiting.splice(i, 1); reject(signal.reason); }
        };
        const item = { owner, start: async () => {
            signal?.removeEventListener('abort', stop);
            try { resolve(await task()); } catch (error) { reject(error); }
        } };
        if (signal?.aborted) return reject(signal.reason);
        signal?.addEventListener('abort', stop, { once: true });
        waiting.push(item);
        next();
    });
}

function inBox(request, signal, seconds) {
    return new Promise((resolve, reject) => {
        const readable = [path.dirname(BOX), modules(), request.books, ...(request.notes ? [request.notes] : [])];
        const child = spawn(process.execPath, [
            '--permission', ...readable.map(folder => '--allow-fs-read=' + folder), '--max-old-space-size=' + HEAP_MB, '--no-warnings', BOX
        ], {
            stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
            // None of the server's settings or keys.
            env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}
        });
        try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* It has already ended. */ }
        let out = '', problem = '', late = false;
        const kill = () => child.kill('SIGKILL');
        const timer = setTimeout(() => { late = true; kill(); }, (seconds + 1) * 1000);
        signal?.addEventListener('abort', kill, { once: true });
        if (signal?.aborted) kill();
        child.stdout.setEncoding('utf8').on('data', text => { out += text; });
        child.stderr.setEncoding('utf8').on('data', text => { problem = (problem + text).slice(-2000); });
        child.stdin.on('error', () => {});
        child.on('error', reject);
        child.on('close', () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', kill);
            if (signal?.aborted) return reject(signal.reason);
            if (late) return resolve({ output: '', errors: `Stopped after ${seconds} seconds. Use a narrower command or fewer files.`, exitCode: 124 });
            try { resolve(JSON.parse(out)); }
            catch {
                console.warn('[terminal]', problem.trim() || 'the box ended without an answer');
                resolve({ output: '', errors: 'The command could not be finished (it may have needed too much memory). Use a narrower command.', exitCode: 137 });
            }
        });
        child.stdin.end(JSON.stringify({ ...request, seconds, head: HEAD, tail: TAIL }));
    });
}

/** Runs a shell command in /library: `books` (a folder, of which the files named in `visible` show), `notes` (a folder)
 *  and the text of _catalog.md. `owner` is whose turn it takes. Gives back { output, errors, exitCode }. */
async function runCommand({ owner, command, books, visible, notes = null, catalog = '', signal, seconds = SECONDS }) {
    const text = String(command || '').trim();
    if (!text || text.length > MAX_COMMAND) return { output: '', errors: `A command has 1 to ${MAX_COMMAND} characters.`, exitCode: 2 };
    const real = folder => fs.realpathSync(folder);
    return inTurn(owner, signal, () => inBox({ command: text, books: real(books), visible, notes: notes && real(notes), catalog }, signal, seconds));
}

module.exports = { runCommand };
