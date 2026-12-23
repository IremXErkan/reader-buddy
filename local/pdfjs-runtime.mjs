// Shared Node.js PDF.js + @napi-rs/canvas runtime configuration.
// Guarantees both native PDF reading (local/pdf-text.js) and text-layer OCR
// (local/text-layer/common.mjs) load identical standard fonts, CJK Adobe CMaps,
// and OpenJPEG/WASM decoders.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const canvasModule = require('@napi-rs/canvas');
for (const name of ['DOMMatrix', 'Path2D', 'ImageData']) {
    if (!globalThis[name] && canvasModule[name]) {
        globalThis[name] = canvasModule[name];
    }
}

const PDFJS_PACKAGE_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const pdfjsAssetUrl = subdir => `${path.join(PDFJS_PACKAGE_DIR, subdir).replace(/\\/g, '/')}/`;

export const STANDARD_FONT_DATA_URL = pdfjsAssetUrl('standard_fonts');
export const CMAP_URL = pdfjsAssetUrl('cmaps');
export const WASM_URL = pdfjsAssetUrl('wasm');
export const PDFJS_VERSION = require('pdfjs-dist/package.json').version;

let pdfjsPromise = null;
export function loadPdfjs() {
    pdfjsPromise ||= import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
    return pdfjsPromise;
}

// PDF.js transfers `data`'s ArrayBuffer to its worker, which detaches it in the caller. By default it gets its own copy,
// so the caller's bytes stay usable (the text-layer pipeline reads the PDF with PDF.js, then writes it with pdf-lib).
// `transfer: true` hands over a buffer the caller no longer needs (a file just read) without the copy.
export function pdfDocumentOptions(bytes, extra = {}, { transfer = false } = {}) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const data = transfer ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength) : new Uint8Array(view);
    return {
        data,
        standardFontDataUrl: STANDARD_FONT_DATA_URL,
        cMapUrl: CMAP_URL,
        cMapPacked: true,
        wasmUrl: WASM_URL,
        isEvalSupported: false,
        ...extra
    };
}

export async function openPdfDocument(bytes, extra = {}, ownership = {}) {
    const pdfjs = await loadPdfjs();
    const task = pdfjs.getDocument(pdfDocumentOptions(bytes, extra, ownership));
    return { pdfjs, task, document: await task.promise };
}
