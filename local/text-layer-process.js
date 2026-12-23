'use strict';

const os = require('node:os');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const { httpError } = require('./src/utils/http-error');
const { t } = require('./src/utils/locale');

const workerPath = path.join(__dirname, 'text-layer', 'process.mjs');

function vpsEnvironment(cores = os.availableParallelism(), env = process.env) {
    const available = Math.max(1, Math.floor(cores / 2));
    const requested = Number(env.OCR_CPU_THREADS);
    const defaultThreads = Math.max(1, Math.floor(cores / 3));
    const threads = Math.min(available, Number.isSafeInteger(requested) && requested > 0 ? requested : defaultThreads);
    const tesseract = Number(env.TESSERACT_PROCESSES);
    return {
        ...env, OCR_DEVICE: 'cpu', OCR_CPU_THREADS: String(threads),
        TESSERACT_PROCESSES: String(Number.isSafeInteger(tesseract) && tesseract > 0 ? Math.min(tesseract, threads) : threads),
        OMP_NUM_THREADS: String(threads), OPENBLAS_NUM_THREADS: String(threads), MKL_NUM_THREADS: String(threads)
    };
}

function terminateTree(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => child.kill());
        killer.once('exit', code => { if (code) child.kill(); });
        return;
    }
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') child.kill(); }
}

function runTextLayerProcess(task, { mode, signal, onProgress = () => {}, onPartial = () => {} } = {}) {
    signal?.throwIfAborted();
    const child = fork(workerPath, [], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [], serialization: 'advanced',
        detached: process.platform !== 'win32', windowsHide: true,
        env: mode === 'vps' ? vpsEnvironment() : process.env
    });
    return new Promise((resolve, reject) => {
        let result, failure;
        const abort = () => terminateTree(child);
        signal?.addEventListener('abort', abort, { once: true });
        child.on('message', message => {
            if (signal?.aborted || failure) return;
            try {
                if (message.type === 'progress') onProgress(message.progress);
                else if (message.type === 'partial') onPartial(message.partial);
                else if (message.type === 'done') result = message;
                else if (message.type === 'failed') failure = httpError(message.status, message.error);
            } catch (error) {
                failure = error;
                abort();
            }
        });
        child.on('error', error => { failure ||= error; });
        child.once('close', code => {
            signal?.removeEventListener('abort', abort);
            if (signal?.aborted) reject(signal.reason);
            else if (failure) reject(failure);
            else if (code === 0 && result) resolve(result);
            else reject(httpError(503, t('server.ocrFailed')));
        });
        child.send({ ...task, background: mode === 'vps' }, error => {
            if (error && !signal?.aborted) { failure ||= error; abort(); }
        });
    });
}

module.exports = { runTextLayerProcess, vpsEnvironment };
