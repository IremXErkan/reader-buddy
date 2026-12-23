// Text-layer PDF from the command line (the home GPU worker runs this on a downloaded PDF):
//   node local/text-layer/cli.mjs <input.pdf> <output> --tier=low|mid|high [--lang=auto|tur|tur+eng] [--pages=1-3,7] [--plan] [--report=file] [--no-layout] [--no-second] [--no-page]
// --lang is Tesseract's language in the low and mid tiers (default auto: detected among the installed languages).
// Without --plan the output is the text-layer PDF; with --plan it is JSON { plan, report } (the server writes the PDF).
// Progress goes to stderr as JSON lines ({"progress": {...}}); with --plan, so do pages finished while the rest are
// made ({"partial": { plan, report }}), so the server can show them before the job ends.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { createTextLayer, planTextLayer } from './pipeline.mjs';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const [input, output] = args.filter(a => !a.startsWith('--'));
const option = key => args.find(a => a.startsWith(`--${key}=`))?.slice(key.length + 3);
if (!input || !output) {
    console.error('Usage: node local/text-layer/cli.mjs <input.pdf> <output> --tier=low|mid|high [--lang=auto|tur|tur+eng] [--pages=1-3,7] [--plan] [--report=file] [--no-layout] [--no-second] [--no-page]');
    process.exit(2);
}
/** "1-3,7" -> [1, 2, 3, 7] */
function parsePages(text) {
    if (!text) return null;
    return text.split(',').flatMap(part => {
        const [from, to = from] = part.split('-').map(Number);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) throw new Error(`Invalid page range: ${part}`);
        return Array.from({ length: to - from + 1 }, (_, k) => from + k);
    });
}
const tier = option('tier') || 'high';
const createDocumentOcr = require('../document-ocr.js');
const ocr = createDocumentOcr.installed() ? createDocumentOcr() : null;
const recognizer = createDocumentOcr.textLayerRecognizer(ocr, { glm: tier === 'high' });
if (recognizer) {
    if (args.includes('--no-layout')) {
        const page = recognizer.page;
        recognizer.layout = null;
        recognizer.page = input => page({ ...input, layout: false });
    }
    if (args.includes('--no-second')) recognizer.second = null;
    if (args.includes('--no-page')) recognizer.page = null;
}
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'text-layer-'));
try {
    const emitIpc = payload => process.stderr.write('\n__READER_IPC__' + JSON.stringify(payload) + '\n');
    const options = {
        tier, language: option('lang') || 'auto', recognizer, pages: parsePages(option('pages')), workDir,
        onProgress: progress => emitIpc({ progress }),
        onPages: args.includes('--plan') ? partial => emitIpc({ partial }) : null
    };
    const source = fs.readFileSync(input);
    const result = args.includes('--plan') ? await planTextLayer(source, options) : await createTextLayer(source, options);
    if (args.includes('--plan')) fs.writeFileSync(output, JSON.stringify({ plan: result.plan, report: result.report }));
    else fs.writeFileSync(output, result.bytes);
    if (option('report')) fs.writeFileSync(option('report'), JSON.stringify(result.report, null, 1));
    console.log(JSON.stringify({ output, tier, language: result.report.language?.used ?? null, pages: result.report.pages, unverifiedWords: result.report.unverifiedWords, timing: result.report.timing }));
} catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
} finally {
    await ocr?.shutdown();
    fs.rmSync(workDir, { recursive: true, force: true });
}
