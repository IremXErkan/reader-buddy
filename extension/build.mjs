// Copies the reader's speech player and TTS API client into extension/core/: a Manifest V3 extension runs no code
// from outside itself. Run again after they change:
//   node extension/build.mjs                       (extension/core/ only)
//   node extension/build.mjs --zip=<file.zip>     (also the installable zip the site offers, /reader-extension.zip)
// The Local/VPS server builds the zip in memory without mutating extension/core/ on disk (buildExtensionZipAsync).
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import path from 'node:path';
import zlib from 'node:zlib';

const deflateRawAsync = promisify(zlib.deflateRaw);
const extensionDir = fileURLToPath(new URL('./', import.meta.url));
const readerCoreDir = fileURLToPath(new URL('../reader-core/', import.meta.url));
// Not part of the installed extension: this script, generated core/, and Chrome's own metadata from an unpacked load.
const EXCLUDED = new Set(['build.mjs', '_metadata', 'core', 'frontend']);
const ZIP_FOLDER = 'reader-extension';
const ENTRY_MODULES = [
    'reader-tts.js', 'reader-cloud-speech.js', 'speech-client.js', 'edge-speech.js',
    'pdf-layout-core.mjs', 'pdf-fonts.mjs', 'pdf-source-selection.mjs'
];
// The shared modules import the dictionary as ../frontend/src/i18n/, so it stands beside core/. The extension is Turkish.
const I18N_DIRECTORY = 'frontend/src/i18n';
const I18N_FILES = ['index.js', 'tr.js', 'en.js'];
const i18nSource = file => path.join(readerCoreDir, '..', I18N_DIRECTORY, file);
const PDFJS_LIB_ENTRIES = ['pdf.mjs', 'pdf.worker.mjs', 'cmaps', 'standard_fonts', 'wasm'];

function collectSharedModules() {
    const files = [...ENTRY_MODULES];
    for (const file of files) {
        const source = readFileSync(path.join(readerCoreDir, file), 'utf8');
        for (const [, name] of source.matchAll(/^import[^'"]*['"]\.\/([^'"]+)['"]/gmu)) {
            if (!files.includes(name)) files.push(name);
        }
    }
    return files;
}

function walkDir(dir, prefix = '', excludeTop = null) {
    const files = [];
    for (const name of readdirSync(dir).sort()) {
        if (name.startsWith('.') || (!prefix && excludeTop?.has(name))) continue;
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) files.push(...walkDir(full, `${prefix}${name}/`));
        else files.push({ name: `${prefix}${name}`, full });
    }
    return files;
}

function collectExtensionSources() {
    const files = walkDir(extensionDir, '', EXCLUDED);
    for (const file of collectSharedModules()) {
        files.push({ name: `core/${file}`, full: path.join(readerCoreDir, file) });
    }
    for (const file of I18N_FILES) files.push({ name: `${I18N_DIRECTORY}/${file}`, full: i18nSource(file) });
    for (const libEntry of PDFJS_LIB_ENTRIES) {
        const full = path.join(readerCoreDir, 'libs', libEntry);
        if (statSync(full).isDirectory()) files.push(...walkDir(full, `core/libs/${libEntry}/`));
        else files.push({ name: `core/libs/${libEntry}`, full });
    }
    return files.sort((a, b) => a.name.localeCompare(b.name));
}

/** Copy the shared reader modules into extension/core/ for unpacked browser development; returns copied names. */
export function buildExtension() {
    const target = path.join(extensionDir, 'core');
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    const modules = collectSharedModules();
    for (const file of modules) {
        copyFileSync(path.join(readerCoreDir, file), path.join(target, file));
    }
    mkdirSync(path.join(extensionDir, I18N_DIRECTORY), { recursive: true });
    for (const file of I18N_FILES) copyFileSync(i18nSource(file), path.join(extensionDir, I18N_DIRECTORY, file));
    for (const libEntry of PDFJS_LIB_ENTRIES) {
        cpSync(path.join(readerCoreDir, 'libs', libEntry), path.join(target, 'libs', libEntry), { recursive: true });
    }
    return modules;
}

function assembleZip(compressedEntries) {
    const local = [];
    const central = [];
    let offset = 0;
    for (const { name, data, body, stored } of compressedEntries) {
        const nameBytes = Buffer.from(name, 'utf8');
        const crc = zlib.crc32(data);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(0x0800, 6);              // UTF-8 names
        header.writeUInt16LE(stored ? 0 : 8, 8);
        header.writeUInt16LE(0, 10);                  // time
        header.writeUInt16LE(0x21, 12);               // date: 1980-01-01 (reproducible archive)
        header.writeUInt32LE(crc, 14);
        header.writeUInt32LE(body.length, 18);
        header.writeUInt32LE(data.length, 22);
        header.writeUInt16LE(nameBytes.length, 26);
        header.writeUInt16LE(0, 28);
        local.push(header, nameBytes, body);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0);
        entry.writeUInt16LE(20, 4);
        entry.writeUInt16LE(20, 6);
        entry.writeUInt16LE(0x0800, 8);
        entry.writeUInt16LE(stored ? 0 : 8, 10);
        entry.writeUInt16LE(0, 12);
        entry.writeUInt16LE(0x21, 14);
        entry.writeUInt32LE(crc, 16);
        entry.writeUInt32LE(body.length, 20);
        entry.writeUInt32LE(data.length, 24);
        entry.writeUInt16LE(nameBytes.length, 28);
        entry.writeUInt32LE(offset, 42);
        central.push(entry, nameBytes);
        offset += header.length + nameBytes.length + body.length;
    }
    const centralSize = central.reduce((sum, part) => sum + part.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(compressedEntries.length, 8);
    end.writeUInt16LE(compressedEntries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, ...central, end]);
}

/** Build the installable zip in memory off the main thread without writing to extension/core/. */
export async function buildExtensionZipAsync() {
    const sources = collectExtensionSources();
    const compressed = await Promise.all(sources.map(async ({ name, full }) => {
        const data = await readFile(full);
        const deflated = await deflateRawAsync(data, { level: 9 });
        const stored = deflated.length >= data.length;
        return { name: `${ZIP_FOLDER}/${name}`, data, body: stored ? data : deflated, stored };
    }));
    return assembleZip(compressed);
}

/** Synchronous variant for CLI scripts: builds extension/core/ and returns the zip buffer. */
export function buildExtensionZip() {
    buildExtension();
    const sources = collectExtensionSources();
    const compressed = sources.map(({ name, full }) => {
        const data = readFileSync(full);
        const deflated = zlib.deflateRawSync(data, { level: 9 });
        const stored = deflated.length >= data.length;
        return { name: `${ZIP_FOLDER}/${name}`, data, body: stored ? data : deflated, stored };
    });
    return assembleZip(compressed);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const zipArg = process.argv.slice(2).find(arg => arg.startsWith('--zip='))?.slice(6);
    if (zipArg) {
        const archive = buildExtensionZip();
        writeFileSync(zipArg, archive);
        console.log(`${zipArg}: ${(archive.length / 1024 / 1024).toFixed(1)} MB`);
    } else {
        console.log(`extension/core: ${buildExtension().join(', ')}`);
    }
}
