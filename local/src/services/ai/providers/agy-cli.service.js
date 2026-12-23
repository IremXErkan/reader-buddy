'use strict';
// Minimal isolated `agy` CLI helper strictly for Gemini Pro (Antigravity ACP):
// binary discovery, sandboxed per-user environment, OAuth login URL extraction,
// and Google OAuth identity status verification.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createInterface } = require('node:readline');
const { httpError } = require('../../../utils/http-error');
const { sha256 } = require('../../../utils/text');
const { t } = require('../../../utils/locale');

const WINDOWS = process.platform === 'win32';
const TOOLS_DIR = path.resolve(__dirname, '..', '..', '..', '..', '.tools');

function agyExecutable() {
    const file = WINDOWS ? 'agy.exe' : 'agy';
    const dirs = [TOOLS_DIR, ...String(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)];
    for (const dir of dirs) {
        const candidate = path.join(dir, file);
        if (fs.existsSync(candidate)) return [candidate];
    }
    return null;
}

function isolatedEnv(home) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
        /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES.*|SYSTEMDRIVE|ProgramData|OS|PROCESSOR_ARCHITECTURE|LANG|LC_ALL)$/i.test(k)));
    const dirs = {
        APPDATA: 'Roaming',
        LOCALAPPDATA: 'Local',
        XDG_CONFIG_HOME: '.config',
        XDG_DATA_HOME: '.local',
        XDG_CACHE_HOME: '.cache',
        TEMP: 'tmp'
    };
    for (const [key, folder] of Object.entries(dirs)) {
        env[key] = path.join(home, folder);
        fs.mkdirSync(env[key], { recursive: true, mode: 0o700 });
    }
    return {
        ...env,
        TMP: env.TEMP,
        TMPDIR: env.TEMP,
        HOME: home,
        USERPROFILE: home,
        GEMINI_CLI_HOME: home,
        // Prevent agy from inheriting the server operator's OS keyring on Windows/macOS.
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
        DISABLE_AUTOUPDATER: '1',
        NO_COLOR: '1',
        BROWSER: 'none'
    };
}

function extractAgyLoginLink(line) {
    const raw = String(line || '').match(/https:\/\/[^\s<>"'\x1b]+/u)?.[0];
    if (!raw || !URL.canParse(raw)) return null;
    const url = new URL(raw);
    if (url.username || url.password || url.host !== 'accounts.google.com' || !/auth|login|signin/i.test(url.pathname)) return null;
    if (url.searchParams.get('redirect_uri') !== 'https://antigravity.google/oauth-callback') return null;
    return url.href;
}

function parseAgyIdentity(stdout, stderr, code) {
    if (code !== 0) return null;
    const text = String(stdout || '') + String(stderr || '');
    const email = text.match(/Signed in as\s+([^\s]+@[^\s]+)\s+\(Google OAuth\)/i)?.[1];
    return email ? sha256(email.toLowerCase()) : null;
}

async function runAgyAuth(action, home, { signal, emit, onInput } = {}) {
    const command = agyExecutable();
    if (!command) throw httpError(503, t('server.noAgy'));
    const [bin, ...prefix] = command;
    const args = action === 'login' ? [...prefix, 'login', '--no-browser'] : [...prefix, 'login', '--status'];
    const env = isolatedEnv(home);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-agy-auth-'));
    try {
        signal?.throwIfAborted();
        const child = spawn(bin, args, { cwd, env, windowsHide: true, shell: false, detached: !WINDOWS });
        const output = { stdout: '', stderr: '' };
        let linked = false;
        let timedOut = false;

        const stop = () => {
            if (child.exitCode !== null || child.signalCode || !child.pid) return;
            if (!WINDOWS) {
                try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
            } else {
                child.kill();
            }
        };
        const timer = setTimeout(() => { timedOut = true; stop(); }, action === 'login' ? 600_000 : 12_000);
        signal?.addEventListener('abort', stop, { once: true });
        child.stdin.on('error', () => {});

        for (const stream of ['stdout', 'stderr']) {
            createInterface({ input: child[stream] }).on('line', line => {
                if (signal?.aborted) return;
                line = line.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '');
                if (action === 'login') {
                    const url = !linked && extractAgyLoginLink(line);
                    if (url) {
                        linked = true;
                        onInput?.(code => child.stdin.end(code + '\n'));
                        emit?.({ url });
                    }
                    return;
                }
                output[stream] = (output[stream] + line + '\n').slice(-16000);
            });
        }

        const closed = new Promise((resolve, reject) => {
            child.once('error', () => reject(httpError(503, t('server.agyNotStarted'))));
            child.once('close', resolve);
        });
        if (action !== 'login') child.stdin.end('');

        let code;
        try { code = await closed; }
        finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }

        signal?.throwIfAborted();
        if (timedOut) throw httpError(504, t('server.timeout'));
        if (action === 'login' && !linked) throw httpError(502, t('server.noLoginLink'));
        if (action === 'status') return parseAgyIdentity(output.stdout, output.stderr, code);
        if (code !== 0) throw httpError(502, t('server.googleNotFinished'));
        return true;
    } finally {
        await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}

module.exports = {
    agyExecutable,
    isolatedEnv,
    extractAgyLoginLink,
    parseAgyIdentity,
    runAgyAuth
};
