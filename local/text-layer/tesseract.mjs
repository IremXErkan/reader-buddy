// Tesseract (CPU, LSTM) as the first reader of the low and mid tiers: one text line per crop (psm 7), words with
// confidences. Several tesseract processes share the crops; each runs single-threaded (OMP_THREAD_LIMIT=1).
// TESSERACT_EXE (default `tesseract` on PATH, or the Windows per-user install) and TESSDATA_DIR (a folder holding
// <language>.traineddata files; tessdata_fast read our test pages as accurately as tessdata_best, twice as fast;
// default: Tesseract's own data) select the engine. Every
// installed language can be used; TESSERACT_LANGUAGES ("eng,tur,deu") limits which ones are offered and tried when
// the document's language is detected.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const WINDOWS_EXE = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Tesseract-OCR', 'tesseract.exe');
const EXE = process.env.TESSERACT_EXE || (process.platform === 'win32' && fs.existsSync(WINDOWS_EXE) ? WINDOWS_EXE : 'tesseract');
const TESSDATA = process.env.TESSDATA_DIR || '';
// One single-threaded process per core, as OCRmyPDF does (measured on the 4-core VPS: 4 processes read 351 lines in
// 11.9 s, 2 in 21.0 s); they run at low priority, so the server keeps answering while they use the idle CPU.
const PROCESSES = Number(process.env.TESSERACT_PROCESSES || Math.max(1, Math.min(16, os.availableParallelism?.() ?? os.cpus().length)));
const NICE = 10;
const DATA_ARGS = TESSDATA ? ['--tessdata-dir', TESSDATA] : [];
// One language ("tur", "chi_sim", "deu_latf") or several joined by "+" (the first is tried first).
export const LANGUAGE_PATTERN = /^[a-z]{3}(?:_[a-z]{2,8})?(?:\+[a-z]{3}(?:_[a-z]{2,8})?){0,3}$/;
// Not offered: the orientation/equation helpers, script models and vertical writing.
const NOT_OFFERED = /^(?:osd|equ)$|_vert$|\//;
// Right-to-left languages: their lines are placed word by word from Tesseract's word boxes (pipeline.mjs).
const RIGHT_TO_LEFT = new Set(['ara', 'heb', 'fas', 'urd', 'yid', 'pus', 'snd', 'uig', 'div', 'syr', 'kur_ara']);
export const isRightToLeft = language => RIGHT_TO_LEFT.has(String(language || '').split('+')[0]);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}　-〿＀-￯]/u;

function run(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(EXE, args, { windowsHide: true, env: { ...process.env, OMP_THREAD_LIMIT: '1' } });
        if (child.pid) try { os.setPriority(child.pid, NICE); } catch (_) { /* Lowering priority is a courtesy, never a requirement. */ }
        let out = '', err = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
        child.on('error', error => reject(Object.assign(new Error(`Tesseract is not available (${EXE}): ${error.message}`), { status: 503 })));
        child.on('close', code => code === 0 ? resolve({ out, err }) : reject(new Error(`tesseract exited ${code}: ${err.slice(-400)}`)));
    });
}
// TSV through the variable, not the "tsv" config file: a TESSDATA_DIR of bare models has no configs/ folder, and
// Tesseract then silently writes plain text (no words would be found at all).
const readList = (list, language, psm = 7) => run([list, 'stdout', ...DATA_ARGS, '-l', language, '--oem', '1', '--psm', String(psm), '-c', 'tessedit_create_tsv=1'])
    .then(({ out, err }) => {
        if (!out.startsWith('level\t')) throw new Error(`Tesseract wrote no TSV (${language}): ${(err || out).trim().slice(-300)}`);
        return out;
    });

/** Parse Tesseract's TSV of a list of crops into results[start + page - 1].words. */
function collectWords(tsv, results, start) {
    for (const row of tsv.split(/\r?\n/).slice(1)) {
        const cells = row.split('\t');
        if (cells.length < 12 || cells[0] !== '5') continue;
        const text = cells.slice(11).join('\t').trim();
        const target = results[start + Number(cells[1]) - 1];
        if (text && target) target.words.push({ text, conf: Number(cells[10]),
            box: { left: Number(cells[6]), top: Number(cells[7]), width: Number(cells[8]), height: Number(cells[9]) } });
    }
}
/** Run `work(files)` on the crops written to `workDir` (Tesseract reads files); they are removed afterwards. */
async function withCropFiles(buffers, workDir, work) {
    fs.mkdirSync(workDir, { recursive: true });
    try {
        const files = buffers.map((buffer, i) => { const file = path.join(workDir, `l${i}.png`); fs.writeFileSync(file, buffer); return file; });
        return await work(files);
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}
async function eachLimited(items, limit, work) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) { const k = next++; await work(items[k], k); }
    }));
}

/** PNG line crops -> [{ text, words: [{ text, conf }] }] in the same order; `ms` is the wall time. psm 13 (a raw line)
 * skips the line finding that psm 7 still does (pipeline.mjs, ink Tesseract's page layout skipped). */
export async function tesseractLines(buffers, workDir, language = 'eng', { psm = 7 } = {}) {
    if (!buffers.length) return { results: [], ms: 0 };
    if (!LANGUAGE_PATTERN.test(language)) throw Object.assign(new Error(`Invalid Tesseract language: ${language}`), { status: 400 });
    const started = performance.now();
    const results = buffers.map(() => ({ text: '', words: [] }));
    await withCropFiles(buffers, workDir, async files => {
        // Contiguous chunks keep each process's page numbers simple: page k of chunk c is crop c.start + k - 1.
        const size = Math.ceil(files.length / PROCESSES), chunks = [];
        for (let start = 0; start < files.length; start += size) chunks.push({ start, files: files.slice(start, start + size) });
        await Promise.all(chunks.map(async (chunk, c) => {
            const list = path.join(workDir, `list${c}.txt`);
            fs.writeFileSync(list, chunk.files.join('\n') + '\n');
            collectWords(await readList(list, language, psm), results, chunk.start);
        }));
    });
    // Chinese and Japanese words follow one another without spaces: Tesseract's word boxes are no spaces there.
    for (const result of results) {
        result.text = result.words.reduce((text, w) => !text ? w.text : text + (CJK.test(text.at(-1)) && CJK.test(w.text[0]) ? '' : ' ') + w.text, '');
    }
    return { results, ms: Math.round(performance.now() - started) };
}

const mean = words => words.reduce((sum, word) => sum + word.conf, 0) / Math.max(1, words.length);
/** tesseractLines, then a line read poorly (mean confidence below 60) read again in English where English is installed
 * and not asked for: a Latin word in a Georgian or Hebrew table is no Georgian (`book` read `ხ00L%`). The English
 * reading is kept when Tesseract is sure of it (>= 80) and clearly surer than of the first (+20). */
export async function tesseractLinesOrLatin(buffers, workDir, language = 'eng', options = {}) {
    const read = await tesseractLines(buffers, workDir, language, options);
    const poor = read.results.map((result, k) => mean(result.words) < 60 ? k : -1).filter(k => k >= 0);
    if (!poor.length || language.split('+').includes('eng') || !(await tesseractLanguages()).includes('eng')) return read;
    const again = await tesseractLines(poor.map(k => buffers[k]), `${workDir}-eng`, 'eng', options);
    poor.forEach((k, i) => {
        const english = again.results[i];
        if (english.words.length && mean(english.words) >= 80 && mean(english.words) > mean(read.results[k].words) + 20) read.results[k] = english;
    });
    return { results: read.results, ms: read.ms + again.ms };
}

/**
 * The language of some sample line crops among `candidates`: every candidate reads the same crops. A model reads
 * its own language most confidently (one without a script's letters reads "ş" as "s" or Cyrillic as Latin, with low
 * confidence), but on code or names the scores lie close together. So English, Tesseract's default, is kept unless
 * another language reads more confidently AND finds letters English lacks (ş, ä, é, Cyrillic): in at least
 * OWN_LETTER_SHARE of the words, or in some words with a clear lead (CLEAR_LEAD points; Italian has few accents).
 * Without English the most confident language wins.
 * Returns { language, scores: { code: mean letter confidence }, ownLetters: { code: share of such words } }.
 */
const OWN_LETTER_SHARE = 0.05;
const CLEAR_LEAD = 1.5;
export async function detectLanguage(buffers, candidates, workDir) {
    // (Nothing to read tells nothing: English, not the first code in the list, which is Arabic.)
    if (candidates.length <= 1 || !buffers.length) return { language: candidates.includes('eng') ? 'eng' : candidates[0] || null, scores: {}, ownLetters: {}, ms: 0 };
    const started = performance.now();
    const scores = {}, ownLetters = {};
    await withCropFiles(buffers, workDir, async files => {
        const list = path.join(workDir, 'sample.txt');
        fs.writeFileSync(list, files.join('\n') + '\n');
        await eachLimited(candidates, PROCESSES, async language => {
            const results = buffers.map(() => ({ words: [] }));
            collectWords(await readList(list, language), results, 0);
            let weighted = 0, letters = 0, words = 0, own = 0;
            for (const word of results.flatMap(r => r.words)) {
                const chars = Array.from(word.text).filter(ch => /\p{L}|\p{N}/u.test(ch));
                if (!chars.length) continue;
                weighted += Math.max(0, word.conf) * chars.length;
                letters += chars.length;
                words++;
                if (chars.some(ch => /\p{L}/u.test(ch) && !/[A-Za-z]/.test(ch))) own++;
            }
            scores[language] = letters ? +(weighted / letters).toFixed(2) : 0;
            ownLetters[language] = words ? +(own / words).toFixed(3) : 0;
        });
    });
    const ranked = [...candidates].sort((a, b) => scores[b] - scores[a]);
    const language = !candidates.includes('eng') ? ranked[0]
        : ranked.find(code => code !== 'eng' && scores[code] > scores.eng &&
            (ownLetters[code] >= OWN_LETTER_SHARE || ownLetters[code] > 0 && scores[code] - scores.eng >= CLEAR_LEAD)) || 'eng';
    return { language, scores, ownLetters, ms: Math.round(performance.now() - started) };
}

/** Whole page images read with Tesseract's own page layout analysis (psm 3), as OCRmyPDF does: per page its words
 * with confidences, pixel boxes and their block/paragraph/line numbers. */
export async function tesseractPages(buffers, workDir, language) {
    if (!LANGUAGE_PATTERN.test(language)) throw Object.assign(new Error(`Invalid Tesseract language: ${language}`), { status: 400 });
    const started = performance.now();
    const pages = buffers.map(() => []);
    await withCropFiles(buffers, workDir, async files => {
        await eachLimited(files, PROCESSES, async (file, k) => {
            const { out } = await run([file, 'stdout', ...DATA_ARGS, '-l', language, '--oem', '1', '--psm', '3', '-c', 'tessedit_create_tsv=1']);
            if (!out.startsWith('level\t')) throw new Error(`Tesseract wrote no TSV (${language})`);
            for (const row of out.split(/\r?\n/).slice(1)) {
                const cells = row.split('\t');
                const text = cells.slice(11).join('\t').trim();
                if (cells.length < 12 || cells[0] !== '5' || !text) continue;
                pages[k].push({ line: `${cells[2]}.${cells[3]}.${cells[4]}`, text, conf: Number(cells[10]),
                    box: { left: Number(cells[6]), top: Number(cells[7]), width: Number(cells[8]), height: Number(cells[9]) } });
            }
        });
    });
    return { pages, ms: Math.round(performance.now() - started) };
}

let languagesPromise = null;
/** The installed languages that can be used (sorted codes); [] when Tesseract is missing. Read once per process. */
export function tesseractLanguages() {
    return languagesPromise ||= run(['--list-langs', ...DATA_ARGS]).then(({ out, err }) => {
        // "List of available languages in "/usr/share/tessdata/" (3):" then one code per line (stdout or stderr).
        const codes = `${out}\n${err}`.split(/\r?\n/).map(line => line.trim()).filter(line => LANGUAGE_PATTERN.test(line) && !NOT_OFFERED.test(line));
        const allowed = (process.env.TESSERACT_LANGUAGES || '').split(/[\s,+]+/).filter(Boolean);
        return [...new Set(codes)].filter(code => !allowed.length || allowed.includes(code)).sort();
    }, () => []);
}
