// One disposable background process owns the PDF and all OCR subprocesses.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import createDocumentOcr from '../document-ocr.js';

const send = (message, done) => process.send(message, done);
let finished = false;
process.once('disconnect', () => {
    if (finished) return;
    if (process.platform === 'win32') {
        const tk = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/pid', String(process.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        tk.on('error', () => process.exit(1));
    } else {
        try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); }
    }
});

process.once('message', async task => {
    const { operation, pdfPath, pages, tier, language, workDir, background } = task;
    let ocr;
    let result;
    try {
        if (background) os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
        const { planTextLayer, writePlannedPages } = await import('./pipeline.mjs');
        const bytes = await fs.readFile(pdfPath);
        if (operation === 'write') {
            const written = await writePlannedPages(bytes, pages, task.tiers);
            await fs.writeFile(task.outputPath, written.bytes);
            result = { type: 'done' };
        } else {
            if (createDocumentOcr.installed()) ocr = createDocumentOcr();
            const recognizer = createDocumentOcr.textLayerRecognizer(ocr, { glm: tier === 'high' });
            const { plan, report } = await planTextLayer(bytes, {
                pages, tier, language, workDir, recognizer,
                onProgress: progress => send({ type: 'progress', progress }),
                onPages: partial => send({ type: 'partial', partial })
            });
            result = { type: 'done', plan, report };
        }
    } catch (error) {
        result = { type: 'failed', status: error.statusCode || error.status || 500, error: error.message };
    } finally {
        await ocr?.shutdown();
    }
    finished = true;
    if (process.connected) send(result, () => process.disconnect());
});
