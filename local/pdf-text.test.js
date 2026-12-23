'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
// Reading a PDF's own text never needs a recognition model.
process.env.OCR_PYTHON = path.join(os.tmpdir(), `reader-policy-no-python-${require('crypto').randomUUID()}`);
const createPdfText = require('./pdf-text');
const { openLibraryStore } = require('./library-store');
const { nativeFontStyle } = require('../reader-core/pdf-fonts.mjs');
const { validBlocks } = require('../reader-core/pdf-layout-core.mjs');
const yauzl = require('yauzl');

function textStream(text, y = 170) {
    return `BT /F1 5 Tf 12 ${y} Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET`;
}
const body = 'This short digital document contains searchable native prose.';
const imageStream = 'q 200 0 0 200 0 0 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID 000000> EI Q';
const colorImageStream = 'q 80 0 0 40 40 80 cm BI /W 2 /H 1 /CS /RGB /BPC 8 /I false /F /AHx ID FF00000000FF> EI Q';
// A white scanned page with a dark illustration in its lower right corner.
const scanStream = 'q 200 0 0 200 0 0 cm BI /W 4 /H 4 /CS /G /BPC 8 /F /AHx ID FFFFFFFF FFFFFFFF FFFFFFFF FFFFFF00> EI Q';
const graphStream = '0 0 0 rg 20 20 2 100 re f 20 20 150 2 re f\n' +
    textStream('Average reward', 180) + '\n' + textStream('Time steps', 40) + '\n' + textStream('x y Q 0 1 2', 100);

function pdf(streams, fonts = ['Helvetica']) {
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', ''];
    const fontRefs = fonts.map(font => {
        const id = objects.length + 1;
        if (typeof font === 'string') {
            objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /${font} >>`);
        } else {
            const file = fs.readFileSync(path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts', font.file));
            objects.push(`<< /Type /Font /Subtype /TrueType /BaseFont /${font.name} /Encoding /WinAnsiEncoding ` +
                `/FirstChar 32 /LastChar 126 /Widths [${Array(95).fill(500).join(' ')}] /FontDescriptor ${id + 1} 0 R >>`,
                `<< /Type /FontDescriptor /FontName /${font.name} /Flags 32 /FontBBox [-600 -300 1400 1100] ` +
                `/ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 ${id + 2} 0 R >>`,
                Buffer.concat([Buffer.from(`<< /Length ${file.length} /Length1 ${file.length} >>\nstream\n`), file, Buffer.from('\nendstream')]));
        }
        return id;
    });
    const firstPageId = objects.length + 1;
    objects[1] = `<< /Type /Pages /Kids [${streams.map((_, index) => `${firstPageId + index * 2} 0 R`).join(' ')}] /Count ${streams.length} >>`;
    for (const stream of streams) {
        const pageId = objects.length + 1;
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << ${fontRefs.map((id, index) => `/F${index + 1} ${id} 0 R`).join(' ')} >> >> /Contents ${pageId + 1} 0 R >>`,
            `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    }
    const chunks = [Buffer.from('%PDF-1.4\n')];
    const offsets = [0];
    let length = chunks[0].length;
    objects.forEach((object, index) => {
        offsets.push(length);
        const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.isBuffer(object) ? object : Buffer.from(object), Buffer.from('\nendobj\n')]);
        chunks.push(chunk);
        length += chunk.length;
    });
    chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF`));
    return Buffer.concat(chunks);
}

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-pdf-policy-'));
    const uploads = path.join(directory, 'uploads');
    fs.mkdirSync(uploads);
    const cleanup = [];
    t.after(async () => {
        for (const release of cleanup.reverse()) await release();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    function add(bookId, streams, fonts) {
        const fileName = `${bookId}_fixture.pdf`;
        const pdfPath = path.join(uploads, fileName);
        fs.writeFileSync(pdfPath, pdf(streams, fonts));
        return { bookId, pdfPath, record: { id: bookId, fileName, bookUrl: `/uploads/${fileName}`, title: bookId, toc: [] } };
    }
    return { directory, uploads, add, cleanup };
}

async function pixels(uploads, url) {
    const image = await loadImage(fs.readFileSync(path.join(uploads, url.slice('/uploads/'.length))));
    const canvas = createCanvas(image.width, image.height);
    try {
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        return { width: canvas.width, height: canvas.height,
            data: context.getImageData(0, 0, canvas.width, canvas.height).data };
    } finally {
        canvas.width = 0; canvas.height = 0;
    }
}

function pixel(image, x, y) {
    const offset = (y * image.width + x) * 4;
    return Array.from(image.data.slice(offset, offset + 4));
}

test('a framed text box stays text; a figure takes its labels into the crop and its caption stays text', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const after = 'Text after the box follows.';
    const source = add('native_frames', [
        // A command framed by a stroked rectangle (as in lecture notes): no picture, the command is text.
        `${textStream(body)}\n0 0 1 RG 1 w 10 100 180 20 re S\n${textStream('ls -l /usr/bin', 107)}\n${textStream(after, 60)}`,
        // A drawn triangle, its label just above it and a caption below.
        `${textStream(body)}\n0 0 0 rg 60 70 m 140 70 l 100 128 l h f\nBT /F1 5 Tf 92 132 Td (Apex) Tj ET\n${textStream('Fig. 1 A drawn shape', 55)}`,
        // A bold section heading at the column's edge just above a picture (a scanned page pasted in): no label of it.
        `BT /F2 5 Tf 12 124 Td (4. Glossary) Tj ET\n${colorImageStream}\n${textStream(after, 60)}`,
        // Under a picture, a bold heading further left than the list after it (the list items alone are paragraphs).
        `${colorImageStream}\nBT /F2 5 Tf 12 70 Td (7. References) Tj ET\n` +
            ['1.', 16, 58, 'For the case study see Bennett, McRobb and Farmer, Systems', 24, 58, 'Analysis and Design Using UML, 2010.', 24, 52,
                '2.', 16, 46, 'R. S. Pressman, Software Engineering.', 24, 46]
                .reduce((streams, value, k, all) => k % 3 ? streams : [...streams, `BT /F1 5 Tf ${all[k + 1]} ${all[k + 2]} Td (${value}) Tj ET`], []).join('\n')
    ], ['Helvetica', 'Helvetica-Bold']);
    const framed = await service.getPdfPage({ ...source, page: 1 });
    assert.deepEqual(framed.blocks.map(block => block.type), ['text', 'text', 'text'], JSON.stringify(framed.blocks.map(b => [b.type, b.text])));
    assert.deepEqual(framed.blocks.map(block => block.text), [body, 'ls -l /usr/bin', after]);
    const figurePage = await service.getPdfPage({ ...source, page: 2 });
    assert.deepEqual(figurePage.blocks.map(block => block.type), ['text', 'image', 'text'], JSON.stringify(figurePage.blocks.map(b => [b.type, b.text])));
    assert.equal(figurePage.blocks[2].text, 'Fig. 1 A drawn shape');
    assert.ok(!figurePage.text.includes('Apex'), 'The label is part of the figure, not page text');
    const figure = figurePage.blocks[1];
    assert.match(figure.alt, /: Apex$/u);
    // The label also stands over the picture where the source sets it, to select word by word.
    assert.deepEqual(figure.words.map(word => word.text), ['Apex']);
    const [label] = figure.words;
    assert.ok(label.bbox.x0 >= figure.bbox.x0 && label.bbox.x1 <= figure.bbox.x1 && label.bbox.y0 >= figure.bbox.y0 && label.bbox.y1 <= figure.bbox.y1,
        `label ${JSON.stringify(label.bbox)} in crop ${JSON.stringify(figure.bbox)}`);
    assert.ok(Math.abs(label.size - 5 * figurePage.height / 200) < 1, `label size ${label.size}`);
    // The crop reaches over the label (top of "Apex" ~68 pt from the page top), not only the drawing (from 72 pt).
    assert.ok(figure.bbox.y0 <= 68 * figurePage.height / 200, `crop top ${figure.bbox.y0}`);
    const crop = await pixels(uploads, figure.imageUrl);
    assert.ok(crop.height >= Math.round((128 - 70 + 4) * figurePage.height / 200), `crop height ${crop.height}`);
    const headed = await service.getPdfPage({ ...source, page: 3 });
    assert.deepEqual(headed.blocks.map(block => block.type === 'image' ? `image${block.words ? ' with labels' : ''}` : block.text),
        ['4. Glossary', 'image', after]);
    const listed = await service.getPdfPage({ ...source, page: 4 });
    assert.deepEqual(listed.blocks.map(block => block.type === 'image' ? `image${block.words ? ' with labels' : ''}` : block.text),
        ['image', '7. References', '1. For the case study see Bennett, McRobb and Farmer, Systems Analysis and Design Using UML, 2010.',
            '2. R. S. Pressman, Software Engineering.']);
});

test('a text page with a little drawn besides its text is not painted with its glyphs; a figure\'s picture has its text', async () => {
    const { pathToFileURL } = require('url');
    const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
    const { extractNativePdfPage } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-graphics.mjs')).href);
    const canvasModule = require('@napi-rs/canvas');
    for (const name of ['DOMMatrix', 'Path2D', 'ImageData']) globalThis[name] ||= canvasModule[name];
    const fonts = path.dirname(require.resolve('pdfjs-dist/package.json')) + '/';
    const task = pdfjs.getDocument({ data: new Uint8Array(pdf([
        // A grey page background, a rule under the running head and the body: nothing a reader would call a picture.
        `0.9 0.9 0.9 rg 0 0 200 200 re f\n0 0 0 RG 0.5 w 12 182 m 188 182 l S\n${textStream('Running head', 186)}\n${textStream(body)}`,
        // A drawn triangle with its label.
        `${textStream(body)}\n0 0 0 rg 60 70 m 140 70 l 100 128 l h f\nBT /F1 5 Tf 92 132 Td (Apex) Tj ET`,
        // Text alone, and a page that also holds an image.
        textStream(body), `${textStream(body)}\n${colorImageStream}`
    ])), standardFontDataUrl: fonts + 'standard_fonts/', cMapUrl: fonts + 'cmaps/', cMapPacked: true, fontExtraProperties: true });
    const document = await task.promise;
    const read = async number => {
        const page = await document.getPage(number);
        const renders = [];
        const render = page.render.bind(page);
        page.render = options => { renders.push(Boolean(options.operationsFilter)); return render(options); };
        const crops = [];
        const result = await extractNativePdfPage(page, document, { OPS: pdfjs.OPS, viewport: page.getViewport({ scale: 2.5 }),
            createCanvas: canvasModule.createCanvas,
            imageUrl: async crop => { crops.push(crop.getContext('2d').getImageData(0, 0, crop.width, crop.height)); return `region-${crops.length}`; } });
        if (result.canvas) { result.canvas.width = 0; result.canvas.height = 0; }
        return { renders, crops, blocks: result.blocks };
    };
    try {
        const plain = await read(1);
        assert.deepEqual(plain.blocks.map(block => block.type), ['text', 'rule', 'text']);
        assert.deepEqual(plain.renders, [true], 'Drawn once, without its text: only a background and a rule besides it');
        const figure = await read(2);
        assert.deepEqual(figure.blocks.map(block => block.type), ['text', 'image']);
        assert.deepEqual(figure.renders, [true, false], 'Something may be a figure: the page gets its picture');
        // The label stands above the triangle: its glyphs are in the picture (the first drawing had none).
        const [crop] = figure.crops, image = figure.blocks[1], [label] = image.words;
        let ink = 0;
        for (let y = Math.floor(label.bbox.y0 - image.bbox.y0); y < Math.ceil(label.bbox.y1 - image.bbox.y0); y++) {
            for (let x = Math.floor(label.bbox.x0 - image.bbox.x0); x < Math.ceil(label.bbox.x1 - image.bbox.x0); x++) {
                if (crop.data[(y * crop.width + x) * 4] < 128) ink++;
            }
        }
        assert.ok(ink > 20, `the label's glyphs are drawn in the crop (${ink} dark pixels)`);
        assert.deepEqual((await read(3)).renders, [], 'Text alone is not drawn at all');
        assert.deepEqual((await read(4)).renders, [false], 'A page with an image is drawn whole at once');
    } finally {
        await task.destroy();
    }
});

test('a figure of two panels is one crop with their letters; a shaded box keeps its paragraphs as text', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const label = (text, x, y) => `BT /F1 5 Tf ${x} ${y} Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET`;
    const source = add('native_panels', [
        // Two drawings side by side, a letter under each, then the caption.
        `${textStream(body)}\n0 0 0 rg 30 90 m 85 90 l 57 130 l h f\n100 90 m 155 90 l 127 130 l h f\n` +
            `${label('(a)', 52, 78)}\n${label('(b)', 122, 78)}\n${textStream('Fig. 2 Two panels', 60)}`,
        // A shaded example box: two rows of text and a drawing inside it.
        `0.9 g 8 20 184 160 re f\n${textStream(body, 165)}\n${textStream(body, 158)}\n0 0 0 rg 60 40 m 140 40 l 100 90 l h f`
    ]);
    const panels = await service.getPdfPage({ ...source, page: 1 });
    assert.deepEqual(panels.blocks.map(block => block.type), ['text', 'image', 'text'], JSON.stringify(panels.blocks.map(b => [b.type, b.text ?? b.alt])));
    assert.match(panels.blocks[1].alt, /\(a\), \(b\)$/u);
    assert.equal(panels.blocks[2].text, 'Fig. 2 Two panels');
    // Both drawings and both letters are inside the one crop.
    const scale = panels.height / 200;
    assert.ok(panels.blocks[1].bbox.x0 <= 30 * scale && panels.blocks[1].bbox.x1 >= 155 * scale, JSON.stringify(panels.blocks[1].bbox));
    assert.ok(panels.blocks[1].bbox.y1 >= (200 - 78) * scale, JSON.stringify(panels.blocks[1].bbox));
    const box = await service.getPdfPage({ ...source, page: 2 });
    assert.deepEqual(box.blocks.map(block => block.type), ['text', 'image'], JSON.stringify(box.blocks.map(b => [b.type, b.text ?? b.alt])));
    assert.equal(box.blocks[0].text, `${body} ${body}`);
    // The crop is the drawing, not the whole box.
    assert.ok(box.blocks[1].bbox.x0 >= 55 * scale && box.blocks[1].bbox.x1 <= 145 * scale && box.blocks[1].bbox.y0 >= (200 - 95) * scale,
        JSON.stringify(box.blocks[1].bbox));
});

test('a text layer\'s word is erased with the ground right behind it: a highlight stays yellow, a badge\'s number white on orange', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    // A yellow band hardly taller than its words (as Word highlights), ending where they end; an orange badge holding a
    // white 7. The text layer's words lie over the source's drawing of their letters (bars, as a scan's ink).
    const bars = (x0, x1, y) => Array.from({ length: Math.floor((x1 - x0) / 3) }, (_, k) => `${x0 + 3 * k + 0.5} ${y} 1.6 3.6 re`).join(' ');
    const source = add('book_layer_ground_source', [
        `1 1 0 rg 20 152.4 66.4 6.8 re f\n0 g ${bars(20, 52, 154.5)} ${bars(54, 70, 154.5)} ${bars(72, 86, 154.5)} f\n` +
        '1 0.5 0 rg 150 100 16 16 re f\n1 g 156 103 3.5 7 re f'
    ]);
    const text = (word, x0, x1, size = 6) => ({ kind: 'text', text: word, x0, x1, face: 'sans-regular', size });
    const lines = [
        { id: 'p1-l000', baseline: 46, bbox: { x0: 20, y0: 41, x1: 86, y1: 47 }, items: [text('Highlighted', 20, 52), { kind: 'space', text: ' ', x0: 52, x1: 54, face: 'sans-regular', size: 6 },
            text('words', 54, 70), { kind: 'space', text: ' ', x0: 70, x1: 72, face: 'sans-regular', size: 6 }, text('here', 72, 86)], text: 'Highlighted words here', block: 'p1-r1', role: 'P' },
        { id: 'p1-l001', baseline: 96, bbox: { x0: 155, y0: 88, x1: 160.6, y1: 98 }, items: [text('7', 155, 160.6, 10)], text: '7', block: 'p1-r2', role: 'P' }
    ];
    const written = await writeTextLayer(fs.readFileSync(source.pdfPath), { pages: [{ page: 1, width: 200, height: 200, viewportTransform: [1, 0, 0, -1, 0, 200], kind: 'vector', lines }] }, { tier: 'low' });
    const layered = add('book_layer_ground', ['']);
    fs.writeFileSync(layered.pdfPath, Buffer.from(written.bytes));
    const [placed] = (await service.getPdfPage({ ...layered, page: 1 })).blocks;
    const backdrop = await pixels(uploads, placed.backdrop.imageUrl);
    const at = word => { const k = backdrop.width / placed.bbox.x1; return pixel(backdrop, Math.round((word.bbox.x0 + word.bbox.x1) / 2 * k), Math.round((word.bbox.y0 + word.bbox.y1) / 2 * k)); };
    const words = Object.fromEntries(placed.words.map(word => [word.text, word]));
    const highlighted = words['Highlighted words here'];
    assert.ok(highlighted && words['7'], JSON.stringify(placed.words.map(word => word.text)));
    const [r, g, b] = at(highlighted);
    assert.ok(r > 200 && g > 200 && b < 120, `the highlight behind the words is yellow: ${[r, g, b]}`);
    assert.ok(parseInt(highlighted.color.slice(1, 3), 16) < 90, `their letters are dark: ${highlighted.color}`);
    const [br, bg, bb] = at(words['7']);
    assert.ok(br > 200 && bg > 80 && bg < 180 && bb < 80, `the badge behind the 7 is orange: ${[br, bg, bb]}`);
    assert.ok(words['7'].color.slice(1).match(/../g).every(hex => parseInt(hex, 16) > 200), `the 7 is white: ${words['7'].color}`);
});

test('a text layer\'s page is placed as its source lays it out: page numbers left out, each row in place, the source behind', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    const row = (id, words, x, y, extra = {}) => {
        const items = [];
        words.forEach((word, k) => {
            if (k) { items.push({ kind: 'space', text: ' ', x0: x, x1: x + 3, face: 'serif-regular', size: 6 }); x += 3; }
            items.push({ kind: 'text', text: word, x0: x, x1: x + word.length * 3, face: 'serif-regular', size: 6 });
            x += word.length * 3;
        });
        return { id, baseline: y, bbox: { x0: items[0].x0, y0: y - 5, x1: x, y1: y + 1 }, items, text: words.join(' '), ...extra };
    };
    const lines = [
        row('p1-l000', ['17'], 20, 15, { artifact: true }),
        row('p1-l001', ['The', 'first', 'block', 'has', 'two', 'rows'], 20, 40, { block: 'p1-r1', role: 'P' }),
        row('p1-l002', ['which', 'are', 'both', 'full', 'width', 'ok'], 20, 48, { block: 'p1-r1', role: 'P' }),
        row('p1-l003', ['The', 'second', 'block', 'starts', 'here', 'ok'], 20, 56, { block: 'p1-r2', role: 'P' }),
        row('p1-l004', ['and', 'ends', 'with', 'this', 'last', 'row'], 20, 64, { block: 'p1-r2', role: 'P' }),
        row('p1-l005', ['x', '=', 'a', '+', 'b'], 70, 90, { block: 'p1-f0', role: 'Formula' }),
        row('p1-l006', ['(1.1)'], 160, 90, { block: 'p1-r3', role: 'P' }),
        row('p1-l007', ['n', '=', '1'], 74, 100, { block: 'p1-f0', role: 'Formula' }),
        row('p1-l008', ['↩'], 180, 110, { artifact: true })
    ];
    const plan = { pages: [{ page: 1, width: 200, height: 200, viewportTransform: [1, 0, 0, -1, 0, 200], kind: 'vector', lines }] };
    const blank = add('book_layer_structure_source', ['']);
    const written = await writeTextLayer(fs.readFileSync(blank.pdfPath), plan, { tier: 'low' });
    const layered = add('book_layer_structure', ['']);
    fs.writeFileSync(layered.pdfPath, Buffer.from(written.bytes));
    const page = await service.getPdfPage({ ...layered, page: 1 });
    assert.equal(page.blocks.length, 1, JSON.stringify(page.blocks));
    const [placed] = page.blocks;
    assert.deepEqual([placed.type, placed.kind], ['text', 'page']);
    // Rows as in the source, one per line; a formula's number stays on its row.
    assert.equal(placed.text, ['The first block has two rows', 'which are both full width ok', 'The second block starts here ok',
        'and ends with this last row', 'x = a + b (1.1)', 'n = 1'].join('\n'));
    assert.ok(!page.text.includes('17'), 'The page number is pagination, not text');
    // ...but it renders visibly in the reader's font (no `art: true`) at its vertical place on the page in both
    // placed and plain views while staying furniture (aria-hidden / overflow-guarded so TTS & Edge Read Aloud skip it).
    const number = placed.words.find(word => word.text === '17');
    assert.ok(number?.furniture && !number.art && placed.words.indexOf(number) < placed.words.findIndex(word => word.text.startsWith('The')), JSON.stringify(number));
    assert.equal(placed.words.find(word => word.text === '↩'), undefined, 'A code wrap arrow stays only in the drawing');
    // Each word where it stands (viewport px of the 200 pt page); the text-free source page behind it.
    const scale = placed.bbox.x1 / 200;
    const second = placed.words.find(word => word.text.startsWith('which'));
    assert.ok(Math.abs(second.bbox.x0 - 20 * scale) < 1 && second.before === '\n', JSON.stringify(second));
    assert.ok(placed.backdrop && placed.backdrop.width > 0 && placed.backdrop.height > 0);
    assert.equal(validBlocks(page.blocks, page.text), true);

    // The page renders in both the white placed format and the reader-styled plain format, and copying a numbered
    // listing strips the leading line numbers while keeping the code's indentation.
    const { renderNativePdfBlocks } = await import('../reader-core/pdf-reader.js');
    const makeNode = (nodeType, tag = '') => {
        const node = {
            nodeType, tag, className: '', dataset: {}, style: {}, childNodes: [], listeners: {},
            classList: { add(...c) { node.className = `${node.className} ${c.join(' ')}`.trim(); } },
            setAttribute(k, v) { node[k] = v; },
            append(...items) { for (const i of items) node.appendChild(typeof i === 'string' ? makeNode(3, i) : i); },
            appendChild(child) { child.parentElement = node; node.childNodes.push(child); return child; },
            replaceWith(next) { const i = node.parentElement.childNodes.indexOf(node); node.parentElement.childNodes[i] = next; next.parentElement = node.parentElement; },
            querySelectorAll: () => [],
            addEventListener(type, fn) { node.listeners[type] = fn; },
            get textContent() { return nodeType === 3 ? tag : node.childNodes.map(c => c.textContent).join(''); },
            set textContent(v) { if (nodeType === 3) tag = v; else { node.childNodes = []; if (v) node.append(v); } },
            get childElementCount() { return node.childNodes.filter(c => c.nodeType === 1).length; }
        };
        return node;
    };
    let currentFragment = null;
    const doc = {
        createElement: tag => makeNode(1, tag),
        createTextNode: text => makeNode(3, text),
        getElementById: () => null,
        defaultView: { getSelection: () => ({ rangeCount: 1, isCollapsed: false, getRangeAt: () => ({ cloneContents: () => currentFragment }) }) }
    };
    // Verify pagination furniture ('17') renders visibly in both placed and plain views while staying aria-hidden for TTS.
    const placedRoot = renderNativePdfBlocks([placed], doc);
    const placedFurnitureRow = placedRoot.childNodes[0].childNodes.find(n => n.className === 'pdf-placed-furniture');
    assert.ok(placedFurnitureRow && placedFurnitureRow['aria-hidden'] === 'true' && placedFurnitureRow.textContent.includes('17'));
    assert.ok(!placedFurnitureRow.childNodes.some(n => n.className?.includes('pdf-placed-art')));
    const plainWithHeader = placedRoot.childNodes[0].setPlain(true);
    const plainFurnitureRow = plainWithHeader.childNodes[0];
    assert.ok(plainFurnitureRow.className.includes('pdf-plain-furniture') && plainFurnitureRow['aria-hidden'] === 'true' && plainFurnitureRow.textContent.includes('17'));
    assert.ok(plainFurnitureRow.childNodes.some(n => n.className === 'pdf-placed-overflow'));
    const listing = {
        ...placed,
        words: [
            { text: '1', bbox: { x0: 20, y0: 10, x1: 26, y1: 16 }, size: 6 },
            { text: 'typedef struct {', before: ' ', bbox: { x0: 30, y0: 10, x1: 110, y1: 20 }, size: 10 },
            { text: '2', before: '\n', bbox: { x0: 20, y0: 24, x1: 26, y1: 30 }, size: 6 },
            { text: 'int x;', before: ' ', bbox: { x0: 52, y0: 24, x1: 82, y1: 34 }, size: 10 },
            { text: '3', before: '\n', bbox: { x0: 20, y0: 38, x1: 26, y1: 44 }, size: 6 },
            { text: '} item;', before: ' ', bbox: { x0: 30, y0: 38, x1: 65, y1: 48 }, size: 10 }
        ],
        text: '1 typedef struct {\n2 int x;\n3 } item;'
    };
    const root = renderNativePdfBlocks([listing], doc);
    assert.equal(root.childNodes[0].className, 'pdf-placed-page');
    const plainPage = root.childNodes[0].setPlain(true);
    assert.equal(plainPage.className, 'pdf-plain-page');
    currentFragment = plainPage;
    let copied = '';
    plainPage.listeners.copy({ clipboardData: { setData: (_type, val) => { copied = val; } }, preventDefault() {} });
    assert.equal(copied, 'typedef struct {\n    int x;\n} item;');
});

test('a vertical CJK column is written and read down the page; a page read sideways is shown upright', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    const { PDFDocument } = require('pdf-lib');
    const line = (id, text, x0, x1, baseline, extra = {}) => ({ id, baseline, bbox: { x0, y0: baseline - 5, x1, y1: baseline + 1 }, text,
        items: [{ kind: 'text', text, x0, x1, face: 'sans-regular', size: 6 }], block: `${id}-b`, role: 'P', ...extra });
    // PDF.js viewports of a 200 pt page: as it stands, turned 270 degrees (a vertical page's columns are its rows) and 90.
    const upright = [1, 0, 0, -1, 0, 200], turned270 = [0, -1, -1, 0, 200, 200], turned90 = [0, 1, 1, 0, 0, 0];
    const plan = { pages: [
        { page: 1, width: 200, height: 200, viewportTransform: upright, kind: 'raster', lines: [
            line('p1-l000', 'Head', 20, 50, 20),
            line('p1-l001', '縦書きの列', 40, 100, 40, { viewportTransform: turned270 })] },
        { page: 2, width: 200, height: 200, viewportTransform: turned90, rotation: 90, kind: 'raster', lines: [line('p2-l000', 'Upright', 20, 90, 40)] }
    ] };
    const blank = add('book_vertical_source', ['', '']);
    const written = await writeTextLayer(fs.readFileSync(blank.pdfPath), plan, { tier: 'mid' });
    assert.equal((await PDFDocument.load(written.bytes)).getPage(1).getRotation().angle, 90);
    const layered = add('book_vertical', ['', '']);
    fs.writeFileSync(layered.pdfPath, Buffer.from(written.bytes));
    const first = (await service.getPdfPage({ ...layered, page: 1 })).blocks[0];
    const column = first.words.find(word => word.text === '縦書きの列');
    // The frame's row at baseline 40 from 40 to 100 is the column at x ~160, from y 40 down to 100 (viewport units).
    const scale = first.bbox.x1 / 200;
    assert.ok(column?.vertical && column.bbox.x0 > 150 * scale && column.bbox.y0 < 45 * scale && column.bbox.y1 > 95 * scale, JSON.stringify(column));
    assert.equal(first.words.find(word => word.text === 'Head')?.vertical, undefined);
    const second = (await service.getPdfPage({ ...layered, page: 2 })).blocks[0];
    assert.equal(second.text, 'Upright');
    assert.equal(second.words[0].vertical, undefined, 'upright once the page is shown turned');
});

test('a line set at an angle is written at its angle and the reader draws it so, from its corner along its line', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    const { lineTurn, mul } = await import('./text-layer/common.mjs');
    const upright = [1, 0, 0, -1, 0, 200];
    const word = (text, x0, x1) => ({ kind: 'text', text, x0, x1, face: 'sans-regular', size: 6 });
    // A label at 30 degrees: level in its own frame, the page turned back about the label's start (40, 60).
    const plan = { pages: [{ page: 1, width: 200, height: 200, viewportTransform: upright, kind: 'raster', lines: [
        { id: 'p1-l000', baseline: 20, bbox: { x0: 20, y0: 15, x1: 50, y1: 21 }, text: 'Level', items: [word('Level', 20, 50)], block: 'b0', role: 'P' },
        { id: 'p1-a000', baseline: 60, bbox: { x0: 40, y0: 55, x1: 110, y1: 61 }, text: 'Angled label', viewportTransform: mul(lineTurn(30, [40, 60]), upright),
            items: [word('Angled', 40, 75), { kind: 'space', text: ' ', x0: 75, x1: 78, face: 'sans-regular', size: 6 }, word('label', 78, 110)], block: 'b1', role: 'P' }] }] };
    const blank = add('book_angled_source', ['']);
    const written = await writeTextLayer(fs.readFileSync(blank.pdfPath), plan, { tier: 'mid' });
    const layered = add('book_angled', ['']);
    fs.writeFileSync(layered.pdfPath, Buffer.from(written.bytes));
    for (const pass of ['made', 'cached']) {
        const page = (await service.getPdfPage({ ...layered, page: 1 })).blocks[0];
        const scale = page.bbox.x1 / 200;
        assert.equal(page.text, 'Level\nAngled label', pass);
        const [level, angled, label] = ['Level', 'Angled', 'label'].map(text => page.words.find(w => w.text === text));
        assert.equal(level.angle, undefined, pass);
        assert.ok(Math.abs(angled.angle - 30) < 0.5 && Math.abs(label.angle - 30) < 0.5, JSON.stringify(angled));
        // Its corner: the baseline start (40, 60) up by 0.8 of the size across the line; its length 35 along it.
        const r = Math.PI / 6;
        assert.ok(Math.abs(angled.corner.x - (40 + 4.8 * Math.sin(r)) * scale) < 1 && Math.abs(angled.corner.y - (60 - 4.8 * Math.cos(r)) * scale) < 1, JSON.stringify(angled));
        assert.ok(Math.abs(angled.length - 35 * scale) < 0.05 * 35 * scale, JSON.stringify(angled));
        assert.equal(angled.vertical, undefined, 'a steep label is no vertical column');
    }
});

test('a page read askew keeps each paragraph\'s region around its words, and each word knows its region', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    const { lineTurn, mul } = await import('./text-layer/common.mjs');
    // The page's frame turned back 3 degrees (a scan read level), two paragraphs of two lines each.
    const frame = mul(lineTurn(3, [100, 100]), [1, 0, 0, -1, 0, 200]);
    const line = (id, text, baseline, block, region) => ({ id, baseline, bbox: { x0: 20, y0: baseline - 6, x1: 180, y1: baseline + 1 }, text, block, role: 'P', region,
        items: [{ kind: 'text', text, x0: 20, x1: 180, face: 'sans-regular', size: 6 }] });
    const first = { x0: 18, y0: 40, x1: 182, y1: 68 }, second = { x0: 18, y0: 78, x1: 182, y1: 106 };
    const plan = { pages: [{ page: 1, width: 200, height: 200, viewportTransform: frame, kind: 'raster', lines: [
        line('p1-l000', 'Alpha', 50, 'b0', first), line('p1-l001', 'Beta', 64, 'b0', first),
        line('p1-l002', 'Gamma', 88, 'b1', second), line('p1-l003', 'Delta', 102, 'b1', second)] }] };
    const blank = add('book_askew_source', ['']);
    const layered = add('book_askew', ['']);
    fs.writeFileSync(layered.pdfPath, Buffer.from((await writeTextLayer(fs.readFileSync(blank.pdfPath), plan, { tier: 'mid' })).bytes));
    const page = (await service.getPdfPage({ ...layered, page: 1 })).blocks[0];
    assert.deepEqual(page.words.map(word => [word.text, word.region]), [['Alpha', 0], ['Beta', 0], ['Gamma', 1], ['Delta', 1]]);
    // Each region takes in the whole of its words, also where the turned line ends lower than it starts.
    for (const word of page.words) {
        const region = page.regions[word.region].bbox;
        assert.ok(word.bbox.x0 >= region.x0 - 1 && word.bbox.x1 <= region.x1 + 1 && word.bbox.y0 >= region.y0 - 1 && word.bbox.y1 <= region.y1 + 1,
            `${word.text} ${JSON.stringify(word.bbox)} in ${JSON.stringify(region)}`);
    }
});

test('the layout model\'s pictures are written with the text layer and the reader takes them, not the backdrop\'s pixels', async t => {
    // GENKI p.42 (user report 2026-11-14): a running head's tab and a frame's corner were found as a picture in the pixels.
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    const line = { id: 'p1-l000', baseline: 30, bbox: { x0: 20, y0: 24, x1: 180, y1: 31 }, text: 'Alpha', block: 'b0', role: 'P',
        items: [{ kind: 'text', text: 'Alpha', x0: 20, x1: 180, face: 'sans-regular', size: 6 }] };
    const page = (number, pictures) => ({ page: number, width: 200, height: 200, viewportTransform: [1, 0, 0, -1, 0, 200], kind: 'raster', lines: [line],
        ...(pictures ? { pictures } : {}) });
    const plan = { pages: [page(1, [{ x0: 40, y0: 100, x1: 120, y1: 160 }]), page(2, [])] };
    const blank = add('book_pictures_source', ['', '']);
    const layered = add('book_pictures', ['', '']);
    fs.writeFileSync(layered.pdfPath, Buffer.from((await writeTextLayer(fs.readFileSync(blank.pdfPath), plan, { tier: 'mid' })).bytes));
    const first = (await service.getPdfPage({ ...layered, page: 1 })).blocks[0];
    const scale = first.bbox.x1 / 200;
    assert.deepEqual(first.pictures.map(box => [box.x0, box.y0, box.x1, box.y1].map(value => Math.round(value / scale))), [[40, 100, 120, 160]]);
    // A page the layout model read and found no picture in has none, whatever its backdrop holds.
    assert.deepEqual((await service.getPdfPage({ ...layered, page: 2 })).blocks[0].pictures, []);
});

test('a PDF\'s own vertical text (characters set down columns) reads column by column, right to left', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    // Digits one per cell, each cell as tall as a digit is wide (5.56 pt), like CJK characters in a column.
    const column = (x, digits) => `BT /F1 10 Tf ${x} 180 Td ${digits.split('').map((ch, k) => `${k ? '0 -5.56 Td ' : ''}(${ch}) Tj`).join(' ')} ET`;
    const source = add('book_native_vertical', [`${column(150, '01234')} ${column(130, '56789')} ${column(110, '97531')}`], ['Helvetica']);
    const page = await service.getPdfPage({ ...source, page: 1 });
    assert.equal(page.source, 'native');
    assert.deepEqual(page.text.split(/\s+/u), ['01234', '56789', '97531'], page.text);
});

test('JPEG 2000 source pixels survive both the PDF renderer and the OCR input renderer', async t => {
    const { add, uploads, cleanup } = fixture(t);
    // Independent 8x8 RGB codestream, every pixel is (210,30,50).
    const jpx = Buffer.from('/0//UQAvAAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAADBwEBBwEBBwEB/1IADAAAAAEAAwQEAAH/XAANQEBISFBISFBISFD/ZAAlAAFDcmVhdGVkIGJ5IE9wZW5KUEVHIHZlcnNpb24gMi41LjT/kAAKAAAAAAAmAAH/k8+0CAK3z7QICJ/PtAgGz4CAgICAgICAgP/Z', 'base64');
    const source = add('jpx', ['q 200 0 0 200 0 0 cm BI /W 8 /H 8 /CS /RGB /BPC 8 /F [/AHx /JPXDecode] ID ' + jpx.toString('hex') + '> EI Q']);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const { openPdf } = await import('./text-layer/common.mjs');
    const doc = await openPdf(fs.readFileSync(source.pdfPath));
    cleanup.push(() => doc.loadingTask.destroy());
    const page = await doc.getPage(1);
    const canvas = createCanvas(200, 200), ctx = canvas.getContext('2d');
    const check = () => {
        const [red, green, blue] = ctx.getImageData(100, 100, 1, 1).data;
        assert.ok(red > 195 && green < 45 && blue < 65, [red, green, blue].join(','));
    };
    await page.render({ canvasContext: ctx, viewport: page.getViewport({ scale: 1 }) }).promise;
    check();
    ctx.clearRect(0, 0, 200, 200);
    const { image } = await service.renderPageImage({ ...source, page: 1, maxDimension: 200 });
    ctx.drawImage(await loadImage(image), 0, 0);
    check();
});

test('mixed and image-only pages retain raster pixels and source reading order', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const below = 'The paragraph follows the source illustration.';
    const source = add('native_figures', [
        `${textStream(body)}\n${colorImageStream}\n${textStream(below, 40)}`,
        colorImageStream
    ]);
    const descriptor = await service.describePdf(source);
    assert.equal(descriptor.textLayer, 'native');
    const mixed = await service.getPdfPage({ ...source, page: 1 });
    assert.equal(mixed.source, 'native');
    assert.equal(mixed.text, `${body}\n\n${below}`);
    assert.deepEqual(mixed.blocks.map(block => block.type), ['text', 'image', 'text']);
    assert.equal(mixed.blocks[0].text, body);
    assert.equal(mixed.blocks[2].text, below);
    const figure = mixed.blocks[1];
    assert.equal(validBlocks(mixed.blocks, mixed.text), true);
    assert.equal(figure.kind, 'figure');
    // Conservative upper bounds include both the rounded-up cell and its end.
    for (const [coordinate, expected] of Object.entries({ x0: 100, y0: 200, x1: 300, y1: 300 })) {
        const dimension = coordinate.startsWith('x') ? mixed.width : mixed.height;
        const quantization = Math.ceil(dimension * (coordinate.endsWith('1') ? 2 : 1) / 256) + 1;
        assert.ok(Math.abs(figure.bbox[coordinate] - expected) <= quantization,
            `${coordinate}: ${figure.bbox[coordinate]} must stay within ${quantization}px of the source ${expected}`);
    }
    assert.ok(figure.bbox.x0 <= 100 && figure.bbox.y0 <= 200 && figure.bbox.x1 >= 300 && figure.bbox.y1 >= 300);
    assert.equal(figure.width, figure.bbox.x1 - figure.bbox.x0);
    assert.equal(figure.height, figure.bbox.y1 - figure.bbox.y0);
    assert.ok(mixed.blocks[0].bbox.y1 < figure.bbox.y0);
    assert.ok(figure.bbox.y1 < mixed.blocks[2].bbox.y0);
    const crop = await pixels(uploads, figure.imageUrl);
    assert.deepEqual(pixel(crop, 50, 50), [255, 0, 0, 255]);
    assert.deepEqual(pixel(crop, 150, 50), [0, 0, 255, 255]);
    const full = await pixels(uploads, mixed.imageUrl);
    assert.deepEqual(pixel(full, 20, 250), [255, 255, 255, 255]);
    assert.deepEqual(pixel(full, 150, 250), pixel(crop, 50, 50));
    assert.deepEqual(pixel(full, 250, 250), pixel(crop, 150, 50));
    const imageOnly = await service.getPdfPage({ ...source, page: 2 });
    assert.equal(imageOnly.source, 'native');
    assert.equal(imageOnly.text, '');
    assert.equal(validBlocks(imageOnly.blocks, ''), true);
    assert.deepEqual(imageOnly.blocks.map(block => block.type), ['image']);
    const imageOnlyCrop = await pixels(uploads, imageOnly.blocks[0].imageUrl);
    assert.deepEqual(pixel(imageOnlyCrop, 50, 50), [255, 0, 0, 255]);
    assert.deepEqual(pixel(imageOnlyCrop, 150, 50), [0, 0, 255, 255]);
    const reopened = createPdfText(uploads);
    cleanup.push(() => reopened.shutdown());
    const nativeCachePath = path.join(uploads, 'pdf', source.bookId, `page-1-v${service.pipelineVersion}-native.json`);
    const legacyCache = JSON.parse(fs.readFileSync(nativeCachePath, 'utf8'));
    delete legacyCache.nativeLayoutVersion;
    legacyCache.text = '';
    legacyCache.blocks = [figure];
    fs.writeFileSync(nativeCachePath, JSON.stringify(legacyCache));
    assert.deepEqual((await reopened.getPdfPage({ ...source, page: 1 })).blocks, mixed.blocks);
    const cropPath = path.join(uploads, figure.imageUrl.slice('/uploads/'.length));
    fs.writeFileSync(cropPath, 'invalid PNG');
    const repaired = await reopened.getPdfPage({ ...source, page: 1 });
    assert.deepEqual(pixel(await pixels(uploads, repaired.blocks[1].imageUrl), 50, 50), [255, 0, 0, 255]);
});

test('two requests describing a book at once read it once', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const source = add('described_once', [textStream(body)]);
    const readFile = fs.promises.readFile;
    let reads = 0;
    fs.promises.readFile = (file, ...rest) => { if (file === source.pdfPath) reads++; return readFile(file, ...rest); };
    t.after(() => { fs.promises.readFile = readFile; });
    const [first, second] = await Promise.all([service.describePdf(source), service.describePdf(source)]);
    assert.deepEqual(first, second);
    assert.equal(first.textLayer, 'native');
    assert.equal(reads, 1, 'The book is opened for one description, which both requests share');
});

test('classification finds prose after long blank/image front matter, recognizes short prose and rejects graph glyphs', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const native = add('native', ['', imageStream, ...Array(9).fill(textStream('Front matter')), textStream(body)]);
    const shortText = 'A short native PDF.';
    const short = add('short', [textStream(shortText)]);
    const title = add('title', ['', textStream('Hello')]);
    const scanned = add('scanned', [imageStream, graphStream, '']);
    assert.equal((await service.describePdf(native)).textLayer, 'native');
    assert.equal((await service.describePdf(short)).textLayer, 'native');
    assert.equal((await service.describePdf(title)).textLayer, 'native');
    assert.equal((await service.describePdf(scanned)).textLayer, 'scanned');
    const cover = await service.getPdfPage({ ...native, page: 1 });
    assert.equal(cover.source, 'native');
    assert.equal(cover.text, '');
    assert.deepEqual(cover.blocks, []);
    assert.equal(cover.imageUrl, undefined);
    assert.equal((await service.getPdfPage({ ...short, page: 1 })).text, shortText);
    const reopened = createPdfText(uploads);
    cleanup.push(() => reopened.shutdown());
    assert.equal((await reopened.describePdf(native)).textLayer, 'native');
    fs.writeFileSync(native.pdfPath, pdf([graphStream]));
    assert.equal((await reopened.describePdf(native)).textLayer, 'scanned');
});

test('a scanned page\'s bold and italic words are told from their pixels; plain words stay regular', async () => {
    const { GlobalFonts } = require('@napi-rs/canvas');
    const fonts = path.join(__dirname, 'text-layer/fonts');
    for (const style of ['Regular', 'Bold', 'Italic']) GlobalFonts.registerFromPath(path.join(fonts, `LiberationSans-${style}.ttf`), `Test${style}`);
    const { measureStyles, scannedPlanLines } = await import('./text-layer/scanned.mjs');
    const canvas = createCanvas(1400, 260);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    context.textBaseline = 'alphabetic';
    // Two lines of 28 px text (200 dpi, ~10 pt): one bold and one italic word among plain ones.
    const rows = [['plain', 'words', 'stand', 'here', 'heavy:Bold', 'beside', 'others'], ['every', 'leaning:Italic', 'word', 'reads', 'upright', 'around', 'it']];
    const lines = rows.map((row, r) => {
        const baseline = 80 + r * 100;
        let x = 20;
        const words = row.map(entry => {
            const [text, style = 'Regular'] = entry.split(':');
            context.font = `28px Test${style}`;
            const width = context.measureText(text).width;
            context.fillText(text, x, baseline);
            const word = { text, score: 1, box: [Math.floor(x) - 1, baseline - 30, Math.ceil(x + width) + 1, baseline + 9], ink: [baseline - 22, baseline + 7] };
            x += width + 14;
            return word;
        });
        return { box: [10, baseline - 32, x, baseline + 10], text: words.map(w => w.text).join(' '), score: 1, ink: [baseline - 22, baseline + 7], words };
    });
    const render = { canvas, scale: 200 / 72 };
    measureStyles(render, lines);
    const faces = new Map(scannedPlanLines(1, { lines }, null, render.scale).lines.flatMap(line => line.items.filter(i => i.kind === 'text').map(i => [i.text, i.face])));
    assert.equal(faces.get('heavy'), 'sans-bold');
    assert.equal(faces.get('leaning'), 'sans-italic');
    for (const text of ['plain', 'words', 'stand', 'beside', 'others', 'every', 'reads', 'upright', 'around']) assert.equal(faces.get(text), 'sans-regular', text);
});

test('native extraction preserves source face names and regular, italic, oblique, bold and distinct-family text', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const faces = ['Helvetica', 'Times-Italic', 'Helvetica-Oblique', 'Helvetica-Bold', 'Courier'];
    const words = ['Regular', 'Italic', 'Oblique', 'Bold', 'Mono'];
    const source = add('styled_native', [`BT 12 170 Td ${words.map((word, index) => `/F${index + 1} 5 Tf (${word}) Tj ( ) Tj`).join(' ')} ET`], faces);
    const page = await service.getPdfPage({ ...source, page: 1 });
    assert.equal(page.source, 'native');
    assert.equal(page.text, words.join(' '));
    const runs = page.blocks[0].runs;
    assert.deepEqual(runs.map(run => run.text.trim()), words);
    assert.deepEqual(runs.map(run => run.fontName), faces);
    assert.deepEqual(runs.map(run => run.fontStyle), ['normal', 'italic', 'oblique', 'normal', 'normal']);
    assert.ok(runs[3].fontWeight >= 600 && runs[0].fontWeight < 600);
    assert.match(runs[0].fontFamily, /sans-serif/u);
    assert.match(runs[1].fontFamily, /serif/u);
    assert.match(runs[4].fontFamily, /monospace/u);
    assert.notEqual(runs[0].fontFamily, runs[1].fontFamily);
    assert.equal(page.imageUrl, undefined);
    const fresh = await service.getPdfPage({ ...source, page: 1 });
    assert.deepEqual(fresh.blocks, page.blocks);
});

test('embedded native typography comes from font tables even when source names have no style words', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const fonts = [
        { name: 'ABCDEF+SourceA', file: 'LiberationSans-Regular.ttf' },
        { name: 'GHIJKL+SourceB', file: 'LiberationSans-Italic.ttf' },
        { name: 'MNOPQR+SourceC', file: 'LiberationSans-Bold.ttf' }
    ];
    const source = add('embedded_native', ['BT 12 170 Td /F1 5 Tf (Regular ) Tj /F2 5 Tf (Italic ) Tj /F3 5 Tf (Bold) Tj ET'], fonts);
    const page = await service.getPdfPage({ ...source, page: 1 });
    assert.equal(page.text, 'Regular Italic Bold');
    assert.deepEqual(page.blocks[0].runs.map(run => [run.fontName, run.fontStyle, run.fontWeight]), [
        ['ABCDEF+SourceA', 'normal', 400], ['GHIJKL+SourceB', 'italic', 400], ['MNOPQR+SourceC', 'normal', 700]
    ]);
    assert.equal(page.imageUrl, undefined);
});

test('native font tables take precedence over misleading face labels and retain real families', () => {
    const directory = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
    const regular = nativeFontStyle({
        name: 'Source-BoldItalic', data: new Uint8Array(fs.readFileSync(path.join(directory, 'LiberationSans-Regular.ttf')))
    });
    assert.equal(regular.fontWeight, 400);
    assert.equal(regular.fontStyle, 'normal');
    assert.match(regular.fontFamily, /Liberation Sans/u);
    const oblique = nativeFontStyle({
        name: 'Source-Oblique', data: new Uint8Array(fs.readFileSync(path.join(directory, 'LiberationSans-Italic.ttf')))
    });
    assert.equal(oblique.fontStyle, 'oblique');
});

test('unknown source metadata and synthesized CFF tables do not invent normal weight or emphasis', () => {
    for (const name of ['ABCDEF+UnspecifiedFace', 'Bookkeeper', 'Blackadder', 'LightHouse']) {
        const unknown = nativeFontStyle({ name, fallbackName: 'serif', cssFontInfo: { italicAngle: null } });
        assert.equal(Object.hasOwn(unknown, 'fontWeight'), false);
        assert.equal(Object.hasOwn(unknown, 'fontStyle'), false);
    }
    const data = new Uint8Array(92);
    const view = new DataView(data.buffer);
    view.setUint32(0, 0x4f54544f);
    view.setUint16(4, 1);
    view.setUint32(12, 0x4f532f32);
    view.setUint32(20, 28);
    view.setUint32(24, 64);
    view.setUint16(32, 500);
    const converted = nativeFontStyle({ name: 'UnspecifiedFace', data });
    assert.equal(Object.hasOwn(converted, 'fontWeight'), false);
    assert.equal(Object.hasOwn(converted, 'fontStyle'), false);
    // The same table in a TrueType font is real weight/style metadata.
    view.setUint32(0, 0x00010000);
    const source = nativeFontStyle({ name: 'UnspecifiedFace', data });
    assert.equal(source.fontWeight, 500);
    assert.equal(source.fontStyle, 'normal');
    view.setUint16(90, 512);
    assert.equal(nativeFontStyle({ name: 'UnspecifiedFace', data }).fontStyle, 'oblique');
});

async function startServer(directory, cleanup) {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const secret = 'isolated-reader-worker-secret-1234567890';
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
        cwd: __dirname, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, READER_MODE: 'vps', DISABLE_AUTH: 'true', HOST: '127.0.0.1', PORT: String(port),
            DATA_DIR: directory, WORKER_SECRET: secret, READER_ENV_FILE: path.join(directory, 'no-env'),
            OCR_PYTHON: path.join(directory, 'no-python'), TEXT_LAYER_PARTIAL_WAIT_MS: '0' }
    });
    let stopped = false;
    const stop = async () => {
        if (stopped) return;
        stopped = true;
        if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
    };
    cleanup.push(stop);
    await new Promise((resolve, reject) => {
        let log = '';
        const timer = setTimeout(() => reject(new Error(`Reader server startup timed out: ${log}`)), 15000);
        const exited = code => { clearTimeout(timer); reject(new Error(`Reader server exited ${code}: ${log}`)); };
        child.once('exit', exited);
        child.once('error', reject);
        child.stderr.on('data', chunk => { log += chunk; });
        child.stdout.on('data', chunk => {
            log += chunk;
            if (log.includes(`http://localhost:${port}`)) {
                clearTimeout(timer);
                child.off('exit', exited);
                resolve();
            }
        });
    });
    const request = async (route, { worker = false, binary = false, body, headers = {}, ...options } = {}) => {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, {
            ...options, body: body === undefined ? undefined : JSON.stringify(body),
            headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                ...(worker ? { Authorization: `Bearer ${secret}` } : {}) }
        });
        return { status: response.status, body: response.status === 204 ? null :
            binary ? Buffer.from(await response.arrayBuffer()) : await response.json() };
    };
    return { request, stop };
}


test('page cache is rebuilt when the source pixels change and removed with the book', async t => {
    const { uploads, add, cleanup } = fixture(t);
    const source = add('changed_figures', [`${textStream(body)}\n${colorImageStream}`]);
    const service = createPdfText(uploads);
    cleanup.push(() => service.shutdown());
    const descriptor = await service.describePdf(source);
    const first = await service.getPdfPage({ ...source, page: 1 });
    assert.deepEqual(pixel(await pixels(uploads, first.blocks[1].imageUrl), 50, 50), [255, 0, 0, 255]);
    fs.writeFileSync(source.pdfPath, pdf([`${textStream(body)}\n${colorImageStream.replace('FF00000000FF', '00FF00FFFF00')}`]));
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(source.pdfPath, future, future);
    await assert.rejects(service.getPdfPage({ ...source, page: 1, expectedSourceVersion: descriptor.sourceVersion }),
        error => error.statusCode === 409);
    const updated = await service.getPdfPage({ ...source, page: 1 });
    const updatedCrop = await pixels(uploads, updated.blocks[1].imageUrl);
    assert.deepEqual(pixel(updatedCrop, 50, 50), [0, 255, 0, 255]);
    assert.deepEqual(pixel(updatedCrop, 150, 50), [255, 255, 0, 255]);
    await service.deleteBookCache(source.bookId);
    assert.equal(fs.existsSync(path.join(uploads, 'pdf', source.bookId)), false);
});

/** The text of one archive entry (EPUB). */
function zipEntry(buffer, name) {
    return new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
        if (error) return reject(error);
        zip.on('entry', entry => {
            if (entry.fileName !== name) return zip.readEntry();
            zip.openReadStream(entry, (failure, stream) => {
                if (failure) return reject(failure);
                const chunks = [];
                stream.on('data', chunk => chunks.push(chunk));
                stream.on('end', () => { zip.close(); resolve(Buffer.concat(chunks).toString('utf8')); });
            });
        });
        zip.on('end', () => resolve(null));
        zip.readEntry();
    }));
}

// A page plan as text-layer/cli.mjs --plan returns it: one line of words over a 200 x 200 pt page (PDF.js viewport, scale 1).
function linePlan(page, words, y = 60) {
    const items = [];
    let x = 20;
    words.forEach((word, k) => {
        if (k) { items.push({ kind: 'space', text: ' ', x0: x, x1: x + 4, face: 'serif-regular', size: 10 }); x += 4; }
        items.push({ kind: 'text', text: word, x0: x, x1: x + word.length * 5, face: 'serif-regular', size: 10 });
        x += word.length * 5;
    });
    return { page, width: 200, height: 200, viewportTransform: [1, 0, 0, -1, 0, 200], kind: 'raster',
        lines: [{ id: `p${page}-l000`, baseline: y, bbox: { x0: 20, y0: y - 8, x1: x, y1: y + 2 }, items, text: words.join(' ') }] };
}

test('text of chosen pages: queue, home worker plan, text-layer PDF, its page text and EPUB', async t => {
    const { PIPELINE_VERSION } = await import('./text-layer/pipeline.mjs');
    const { directory, uploads, add, cleanup } = fixture(t);
    const scanned = add('book_scanned_api', [scanStream, scanStream, graphStream]);
    const { db, books } = openLibraryStore(directory);
    books.add({ ...scanned.record });
    db.close();
    const { request, stop } = await startServer(directory, cleanup);
    const route = `/api/books/${scanned.bookId}`;
    assert.equal((await request(`${route}/pdf`)).body.textLayer, 'scanned');
    const sourcePage = (await request(`${route}/pdf/pages/1`)).body;
    assert.equal(sourcePage.source, 'native');
    assert.deepEqual(sourcePage.blocks.map(block => block.type), ['image']);
    const servedFigure = await request(sourcePage.blocks[0].imageUrl, { binary: true });
    assert.equal(servedFigure.status, 200);
    const decodedFigure = await loadImage(servedFigure.body);
    const figureCanvas = createCanvas(decodedFigure.width, decodedFigure.height);
    try {
        const context = figureCanvas.getContext('2d');
        context.drawImage(decodedFigure, 0, 0);
        assert.deepEqual(Array.from(context.getImageData(450, 450, 1, 1).data), [0, 0, 0, 255]);
        assert.deepEqual(Array.from(context.getImageData(250, 250, 1, 1).data), [255, 255, 255, 255]);
    } finally {
        figureCanvas.width = 0; figureCanvas.height = 0;
    }

    // Without GLM-OCR here the GPU levels run on the home worker only; requests of one level and place share a job.
    const status = (await request(`${route}/text-layer`)).body;
    assert.equal(status.capabilities.compute, true);
    assert.equal(status.capabilities.here, false);
    assert.equal(status.source.textLayer, 'scanned');
    // This test booted without an OCR runtime. Server requests must not be sent to the configured remote worker.
    const onServer = await request(`${route}/text-layer`, { method: 'POST', body: { tier: 'high', place: 'vps', pages: '1' } });
    assert.equal(onServer.status, 503);
    assert.match(onServer.body.error, /GLM-OCR/u);
    assert.equal((await request(`${route}/text-layer`, { method: 'POST', body: { tier: 'high', place: 'compute', pages: '4' } })).status, 400);
    const first = await request(`${route}/text-layer`, { method: 'POST', body: { tier: 'high', place: 'compute', pages: '1' } });
    assert.equal(first.status, 202);
    const joined = (await request(`${route}/text-layer`, { method: 'POST', body: { tier: 'high', place: 'compute', pages: '2' } })).body;
    assert.equal(joined.job.id, first.body.job.id);
    assert.deepEqual(joined.job.pages, [1, 2]);
    assert.equal((await request('/api/compute/queue', { worker: true })).body.totals.pending, 2);

    const lease = (await request('/api/compute/text-layer/jobs', { worker: true })).body;
    assert.deepEqual([lease.id, lease.tier, lease.pages, lease.pipelineVersion], [first.body.job.id, 'high', [1, 2], PIPELINE_VERSION]);
    assert.equal((await request('/api/compute/text-layer/jobs', { worker: true })).status, 204);
    const input = await request(lease.inputUrl, { binary: true, headers: { 'X-Compute-Lease': lease.leaseToken }, worker: true });
    assert.deepEqual(input.body, fs.readFileSync(scanned.pdfPath));
    assert.equal((await request(`/api/compute/text-layer/jobs/${lease.id}/progress`, { worker: true, method: 'POST',
        body: { leaseToken: lease.leaseToken, progress: { stage: 'read', done: 3, total: 9 } } })).status, 200);
    assert.deepEqual((await request(`${route}/text-layer`)).body.jobs[0].progress, { stage: 'read', done: 3, total: 9 });
    const words = ['Recognized', 'words', 'over', 'the', 'scan.'];
    // A page finished while the job runs is written into the text-layer PDF (here at once), readable before the job ends.
    const partial = await request(`/api/compute/text-layer/jobs/${lease.id}/partial`, { worker: true, method: 'POST', body: {
        leaseToken: lease.leaseToken, plan: { pages: [linePlan(1, words)] },
        report: { pipelineVersion: PIPELINE_VERSION, pageQuality: [{ page: 1, tier: 'high', words: 5, unverifiedWords: 1 }] } } });
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    let early = null;
    for (let k = 0; k < 100 && !early; k++) {
        early = (await request(`${route}/text-layer`)).body.edition;
        if (!early) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual([early?.textLayer.pages, early?.textLayer.words], [1, 5]);
    assert.equal((await request(`${route}/text-layer`)).body.jobs[0].status, 'processing');
    assert.equal((await request(`/api/books/${early.id}/pdf/pages/1`)).body.blocks[0].text, words.join(' '));
    const completed = await request(`/api/compute/text-layer/jobs/${lease.id}/complete`, { worker: true, method: 'POST', body: {
        leaseToken: lease.leaseToken, plan: { pages: [linePlan(1, words)] },
        report: { pipelineVersion: PIPELINE_VERSION, pageQuality: [{ page: 1, tier: 'high', words: 5, unverifiedWords: 1 }, { page: 2, tier: 'high', words: 0, unverifiedWords: 0 }] } } });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.status, 'completed');

    // The text-layer PDF: a hidden edition whose page 1 now reads the words; page 2 is done but has none.
    const ready = (await request(`${route}/text-layer`)).body;
    const edition = ready.edition;
    assert.equal(edition.editionKind, 'text-layer');
    assert.equal(edition.editionOf, scanned.bookId);
    assert.deepEqual([edition.textLayer.pages, edition.textLayer.totalPages, edition.textLayer.words, edition.textLayer.unverifiedWords,
        edition.textLayer.tierTitle], [2, 3, 5, 1, 'En yüksek']);
    assert.deepEqual((await request('/api/books')).body.map(book => book.id).sort(), [scanned.bookId, edition.id].sort());
    const textPage = (await request(`/api/books/${edition.id}/pdf/pages/1`)).body;
    // The page as its source lays it out: the words in place over the source without its text (the scan's
    // illustration stays in that backdrop).
    assert.deepEqual(textPage.blocks.map(block => [block.type, block.kind]), [['text', 'page']], JSON.stringify(textPage.blocks));
    assert.equal(textPage.blocks[0].text, words.join(' '));
    assert.match(textPage.blocks[0].backdrop.imageUrl, new RegExp(`^/uploads/pdf/${edition.id}/page-1-v\\d+-native-region-1\\.png$`, 'u'));
    assert.equal((await request(textPage.blocks[0].backdrop.imageUrl, { binary: true })).status, 200);
    // Requests through the text-layer PDF are about its source; pages at this level are not made again.
    const again = await request(`/api/books/${edition.id}/text-layer`, { method: 'POST', body: { tier: 'high', place: 'compute', pages: '1-2' } });
    assert.equal(again.status, 200);
    assert.equal(again.body.job, null);
    assert.equal(again.body.skippedPages, 2);

    // A plan for a page the job did not ask for is refused with a final 422 and its reason (the worker reports it and
    // goes on; a retry would only meet the ended lease); the failed job can be retried or removed.
    const retry = (await request(`${route}/text-layer`, { method: 'POST', body: { tier: 'high', place: 'compute', pages: '3', regenerate: true } })).body;
    const retryLease = (await request('/api/compute/text-layer/jobs', { worker: true })).body;
    assert.equal(retryLease.id, retry.job.id);
    const wrongPlan = { leaseToken: retryLease.leaseToken, plan: { pages: [linePlan(1, ['Wrong'])] }, report: { pipelineVersion: PIPELINE_VERSION, pageQuality: [] } };
    const rejected = await request(`/api/compute/text-layer/jobs/${retryLease.id}/complete`, { worker: true, method: 'POST', body: wrongPlan });
    assert.deepEqual([rejected.status, rejected.body.error], [422, 'Metin planı geçersiz.']);
    assert.equal((await request(`/api/compute/text-layer/jobs/${retryLease.id}/complete`, { worker: true, method: 'POST', body: wrongPlan })).status, 409);
    const failedJob = (await request(`${route}/text-layer`)).body.jobs.find(job => job.id === retry.job.id);
    assert.deepEqual([failedJob.status, failedJob.error], ['failed', 'Metin planı geçersiz.']);
    assert.equal((await request('/api/compute/queue/retry', { worker: true, method: 'POST', body: {} })).body.retried, 1);
    const canceled = (await request(`${route}/text-layer/jobs/${retry.job.id}`, { method: 'DELETE' })).body;
    assert.deepEqual(canceled.canceled.map(job => job.id), [retry.job.id]);
    assert.equal((await request('/api/compute/text-layer/jobs', { worker: true })).status, 204);

    // The EPUB is made from the text-layer PDF: page 1 as text, the text-less page 2 as its source image.
    const epub = (await request(`${route}/epub`, { method: 'POST' })).body;
    assert.equal(epub.editionKind, 'epub');
    assert.equal(epub.editionPages.total, 3);
    const archive = (await request(epub.bookUrl, { binary: true })).body;
    const firstPage = await zipEntry(archive, 'OEBPS/page-0001.xhtml');
    assert.match(firstPage, /<div class="placed-page"[^>]*><img class="placed-backdrop" src="images\/page-0001-1\.png"/u);
    assert.match(firstPage.replace(/<[^>]+>/gu, ''), /Recognized words over the scan\./u);
    assert.match(await zipEntry(archive, 'OEBPS/page-0002.xhtml'), /<img src="images\/page-0002\.jpg"/u);
    assert.equal((await request(`${route}/epub`, { method: 'POST' })).body.id, epub.id, 'An up-to-date EPUB is reused');

    // Clearing the text removes the text-layer PDF, the EPUB and the stored plans; the source PDF stays.
    const cleared = await request(`${route}/text-layer`, { method: 'DELETE' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.edition, null);
    assert.deepEqual((await request('/api/books')).body.map(book => book.id), [scanned.bookId]);
    assert.equal(fs.existsSync(path.join(uploads, edition.fileName)), false);
    assert.equal(fs.existsSync(path.join(uploads, 'pdf', scanned.bookId, 'text-layer-plans.json')), false);
    await stop();
});

test('scanned readings keep descender/lowercase romaji and page peers without claiming stacked kanji or katakana prose', async () => {
    const { scannedPlanLines } = await import('./text-layer/scanned.mjs');
    const makeRow = (text, baseline, size, topEm, bottomEm, x0 = 50, x1 = 240) => {
        const top = baseline - size * topEm, bottom = baseline + size * bottomEm;
        const box = [x0, top - 2, x1, bottom + 2], ink = [top, bottom];
        return { text, box, ink, em: size, score: 0.99, words: [{ text, score: 0.99, box, ink }] };
    };
    const plan = scannedPlanLines(1, { lines: [
        makeRow('りゅうがくせいです。', 253, 10, 0.75, 0.08),
        makeRow('Ryuugakusee desu.', 262.45, 8.5, 0.72, 0.21),
        makeRow('(I am) an international student.', 275.04, 9.5, 0.72, 0.21),
        makeRow('さんねんせい', 310, 10, 0.75, 0.08),
        makeRow('sannensee', 319.1, 8.0, 0.50, 0),
        makeRow('third-year student', 335, 9.5, 0.72, 0),
        makeRow('せんこうは', 360, 10, 0.75, 0.08),
        makeRow('Senkoo wa', 369.0, 8.0, 0.72, 0),
        makeRow('ソラさん', 420, 10, 0.75, 0.08, 260, 420),
        makeRow('Sora san', 429.4, 7.6, 0.72, 0, 260, 420),
        makeRow('初版発行', 460, 6.5, 0.75, 0.08),
        makeRow('第2版発行', 470.4, 7.4, 0.75, 0.08),
        makeRow('スキー', 500, 9.1, 0.75, 0.08),
        makeRow('スーツ', 513.1, 7.8, 0.75, 0.08),
        makeRow('When you write vertically', 535, 9.5, 0.72, 0.21),
        makeRow('めあリい', 553, 5.2, 0.75, 0.08),
        makeRow('メアリーさん', 561.5, 9.5, 0.75, 0.08)
    ] }, null, 1);
    const byText = text => plan.lines.find(line => line.text === text);
    for (const reading of ['Ryuugakusee desu.', 'sannensee', 'Senkoo wa', 'Sora san', 'めあリい']) {
        assert.equal(byText(reading)?.ruby, true, `${reading} should be marked Ruby`);
    }
    for (const textLine of ['初版発行', 'スーツ', '(I am) an international student.']) {
        assert.ok(byText(textLine), `${textLine} should be planned`);
        assert.equal(Boolean(byText(textLine).ruby), false, `${textLine} should stay plain text`);
    }
});

test('tall upright vertical CJK columns keep ink-measured size and vertical spacing instead of 0.6 shrinkage', async () => {
    const { scannedPlanLines } = await import('./text-layer/scanned.mjs');
    const scale = 200 / 72;

    // 1. Tight vertical map label (太平洋 beside 北海道 Hokkaido) plus un-tightened fallback column.
    const mapPlan = scannedPlanLines(3, {
        lines: [
            {
                box: [908, 550, 1085, 583], ink: [555, 578], score: 1, text: '北海道 Hokkaido',
                words: [
                    { text: '北海道', score: 1, box: [908, 550, 995, 583], ink: [555, 578] },
                    { text: 'Hokkaido', score: 1, box: [1001, 550, 1085, 583], ink: [555, 578], space: true }
                ]
            },
            {
                box: [869, 758, 895, 849], ink: [763, 844], score: 1, text: '太平洋',
                words: [{ text: '太平洋', score: 1, box: [869, 758, 895, 849] }]
            },
            {
                box: [120, 920, 148, 1010], ink: [920, 1010], score: 1, text: '日本語',
                words: [{ text: '日本語', score: 1, box: [120, 920, 148, 1010] }]
            }
        ]
    }, null, scale);
    const mapByText = text => mapPlan.lines.find(line => line.text === text);
    for (const ch of ['太', '平', '洋']) {
        const piece = mapByText(ch);
        assert.ok(piece, `expected split piece ${ch}`);
        assert.ok(piece.items[0].size >= 10 && piece.items[0].size <= 12.5, `${ch} size=${piece.items[0].size}`);
    }
    assert.ok(mapByText('太').bbox.y0 < mapByText('平').bbox.y0 && mapByText('平').bbox.y0 < mapByText('洋').bbox.y0);
    for (const ch of ['日', '本', '語']) {
        const piece = mapByText(ch);
        assert.ok(piece && piece.items[0].size >= 9.5, `${ch} fallback size=${piece?.items[0].size}`);
    }

    // 2. Wide-pitch vertical table column (やややや aligned vertically with う り ふ rows at ~16 pt).
    const tablePlan = scannedPlanLines(6, {
        lines: [
            {
                box: [886, 424, 924, 708], ink: [439, 697], score: 1, text: 'やややや',
                words: [{ text: 'やややや', score: 1, box: [886, 424, 924, 708] }]
            },
            {
                box: [420, 441, 610, 479], ink: [443, 476], score: 1, text: 'う り ふ',
                words: [
                    { text: 'う', score: 1, box: [420, 441, 456, 479], ink: [443, 476] },
                    { text: 'り', score: 1, box: [500, 441, 536, 479], ink: [443, 476], space: true },
                    { text: 'ふ', score: 1, box: [574, 441, 610, 479], ink: [443, 476], space: true }
                ]
            }
        ]
    }, null, scale);
    const yaRow = tablePlan.lines.find(line => line.text.includes('や'));
    assert.ok(yaRow && yaRow.text.includes('う'), `expected や to align with う row, got ${JSON.stringify(tablePlan.lines.map(l => l.text))}`);
    assert.ok(yaRow.items[0].size >= 14, `や size=${yaRow.items[0].size}`);
});

test('pen-underlined short words stay at line size while true small marks, large words, and mixed scripts hold', async () => {
    const { scannedPlanLines } = await import('./text-layer/scanned.mjs');
    const scale = 200 / 72;
    const emPx = 10.5 * scale;   // ~29.17 px per 10.5 pt
    const mkWord = (text, x, width, baselinePx, topRatio, bottomRatio, opts = {}) => ({
        text,
        score: 1,
        space: opts.space ?? true,
        box: [Math.round(x), Math.round(baselinePx - 0.85 * emPx), Math.round(x + width), Math.round(baselinePx + 0.3 * emPx)],
        ink: [Math.round(baselinePx - topRatio * emPx), Math.round(baselinePx + bottomRatio * emPx)],
        ...(opts.parts ? { parts: opts.parts } : {})
    });
    const mkLine = (words, baselinePx) => ({
        box: [words[0].box[0] - 2, Math.round(baselinePx - 0.85 * emPx), words.at(-1).box[2] + 2, Math.round(baselinePx + 0.3 * emPx)],
        ink: [Math.round(baselinePx - 0.72 * emPx), Math.round(baselinePx + 0.21 * emPx)],
        text: words.map(w => w.text).join(' '),
        score: 1,
        words
    });

    // Underlined short words ('at', 'or', 'to', 'a') + thin-ink 'so': bottom extends ~0.31 em under baseline, top stays at x/t-height.
    // Width matches 10.5 pt advance in parts (or padded box with pen loop), keeping every word at 10.5 pt.
    const line1 = mkLine([
        mkWord('staff', 100, 1.9 * emPx, 200, 0.72, 0, { space: false }),
        mkWord('at', 170, 1.06 * emPx, 200, 0.62, 0.27, { parts: [['a', 172, 184], ['t', 184, 195]] }),
        mkWord('or', 220, 1.30 * emPx, 200, 0.56, 0.37, { parts: [['o', 222, 237], ['r', 237, 252]] }),
        mkWord('so', 270, 1.16 * emPx, 200, 0.50, -0.29, { parts: [['s', 274, 286], ['o', 286, 298]] }),
        mkWord('to', 320, 1.13 * emPx, 200, 0.60, 0.30, { parts: [['t', 323, 333], ['o', 333, 348]] }),
        mkWord('a', 370, 0.68 * emPx, 200, 0.56, 0.37, { parts: [['a', 373, 386]] }),
        mkWord('further', 410, 2.7 * emPx, 200, 0.72, 0),
        mkWord('develop', 500, 3.0 * emPx, 200, 0.72, 0.21)
    ], 200);
    // Repeat without `parts` on 'at'/'a' to confirm vertical risesAbove guard also protects box-only cases.
    const line2 = mkLine([
        mkWord('markets', 100, 3.3 * emPx, 260, 0.72, 0, { space: false }),
        mkWord('at', 210, 1.06 * emPx, 260, 0.62, 0.27),
        mkWord('a', 260, 0.68 * emPx, 260, 0.56, 0.37),
        mkWord('global', 300, 2.5 * emPx, 260, 0.72, 0.21),
        mkWord('theme', 390, 2.5 * emPx, 260, 0.72, 0)
    ], 260);

    // Genuine small footnote mark ('11') + genuine larger word ('BIG') in 10.5 pt line.
    const markWord = { text: '11', score: 1, space: true, box: [255, 300, 271, 315], ink: [300, 312] };
    const bigEm = 18 * scale;
    const bigWord = { text: 'BIG', score: 1, space: true, box: [395, Math.round(330 - 0.75 * bigEm), Math.round(395 + 1.8 * bigEm), 330], ink: [Math.round(330 - 0.72 * bigEm), 330] };
    const line3 = {
        box: [98, 298, bigWord.box[2] + 2, 336],
        ink: [Math.round(330 - 0.72 * emPx), 336],
        text: 'Introduction 11 continues BIG work',
        score: 1,
        words: [
            mkWord('Introduction', 100, 5.0 * emPx, 330, 0.72, 0, { space: false }),
            markWord,
            mkWord('continues', 280, 3.8 * emPx, 330, 0.72, 0),
            bigWord,
            mkWord('work', 505, 2.0 * emPx, 330, 0.72, 0)
        ]
    };

    // Mixed-script twoSizes line ('キャ kya ビャ bya'): ~18 pt kana + ~9.5 pt romaji.
    const kEm = 18 * scale, rEm = 9.5 * scale;
    const line4 = {
        box: [100, 370, 380, 422],
        ink: [374, 419],
        text: 'キャ kya ビャ bya',
        score: 1,
        words: [
            { text: 'キャ', score: 1, space: false, box: [100, 372, Math.round(100 + 2 * kEm), 420], ink: [Math.round(416 - 0.75 * kEm), Math.round(416 + 0.08 * kEm)] },
            { text: 'kya', score: 1, space: true, box: [215, 392, Math.round(215 + 1.6 * rEm), 418], ink: [Math.round(414 - 0.72 * rEm), Math.round(414 + 0.21 * rEm)] },
            { text: 'ビャ', score: 1, space: true, box: [275, 372, Math.round(275 + 2 * kEm), 420], ink: [Math.round(416 - 0.75 * kEm), Math.round(416 + 0.08 * kEm)] },
            { text: 'bya', score: 1, space: true, box: [390, 392, Math.round(390 + 1.6 * rEm), 418], ink: [Math.round(414 - 0.72 * rEm), Math.round(414 + 0.21 * rEm)] }
        ]
    };

    const plan = scannedPlanLines(4, { lines: [line1, line2, line3, line4] }, null, scale);
    for (const idx of [0, 1]) {
        const items = plan.lines[idx].items.filter(i => i.kind === 'text');
        const distinct = new Set(items.map(i => i.size));
        assert.equal(distinct.size, 1, `line ${idx + 1} expected uniform size, got ${items.map(i => `${i.text}:${i.size}`).join(', ')}`);
        assert.equal(items[0].size, 10.5);
    }
    const items3 = new Map(plan.lines[2].items.filter(i => i.kind === 'text').map(i => [i.text, i.size]));
    assert.ok(items3.get('11') < 8, `footnote 11 should stay small, got ${items3.get('11')}`);
    assert.ok(items3.get('BIG') > 15, `BIG should stay enlarged, got ${items3.get('BIG')}`);
    assert.equal(items3.get('Introduction'), items3.get('continues'));

    const items4 = new Map(plan.lines[3].items.filter(i => i.kind === 'text').map(i => [i.text, i.size]));
    assert.ok(items4.get('キャ') >= 16 && items4.get('ビャ') >= 16, `kana size=${items4.get('キャ')}`);
    assert.ok(items4.get('kya') <= 11 && items4.get('bya') <= 11, `romaji size=${items4.get('kya')}`);
});

test('hybrid tagged source PDFs isolate source MCIDs, drop angled own-text duplicates and keep numbered list markers', async () => {
    const { withoutOwnText } = await import('./text-layer/scanned.mjs');
    const { writeTextLayer } = await import('./text-layer/writer.mjs');
    const { renderNativePdfBlocks } = await import('../reader-core/pdf-reader.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-hybrid-mcid-'));
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    const service = createPdfText(uploads);
    const add = (id, streams) => {
        const pdfPath = path.join(uploads, `${id}.pdf`);
        fs.writeFileSync(pdfPath, pdf(streams));
        return { bookId: id, pdfPath };
    };

    try {
        // 1) Angled OCR line lying over native ownText (e.g. a deskewed hybrid Word page) is filtered out too, while
        // genuine angled labels outside native text survive.
        const own = [[100, 100, 500, 140]];
        const cleaned = withoutOwnText({
            lines: [
                { box: [105, 105, 495, 137], angle: -0.5, origin: [105, 105], text: 'Duplicate own note' },
                { box: [100, 320, 220, 350], angle: -30, origin: [100, 320], text: 'Map Label' },
                { box: [100, 180, 300, 210], text: 'Level body row' }
            ],
            angled: [
                { box: [105, 105, 495, 137], angle: -0.5, origin: [105, 105] },
                { box: [100, 320, 220, 350], angle: -30, origin: [100, 320] }
            ]
        }, own);
        assert.deepEqual(cleaned.lines.map(l => l.text), ['Map Label', 'Level body row']);
        assert.equal(cleaned.angled.length, 1);

        // 2) Pre-existing /MCID 0..2 on native headings/caption/lists never collide with appended ReaderTextLayer, and
        // digit-only list markers ("1.", "2.") beside prose stay real text while standalone numbers remain furniture.
        const sourceStream = [
            'BT /F1 8 Tf /P << /MCID 0 >> BDC 20 175 Td (Heading One) Tj EMC',
            ' /P << /MCID 1 >> BDC 0 -115 Td (1.) Tj EMC',
            ' /P << /MCID 2 >> BDC 18 0 Td (First numbered reference item) Tj EMC',
            ' /P << /MCID 3 >> BDC -18 -40 Td (17) Tj EMC ET'
        ].join('');
        const blank = add('hybrid_src', [sourceStream]);
        const word = (text, x0, x1) => ({ kind: 'text', text, x0, x1, face: 'sans-regular', size: 8, color: '#000000' });
        const ocrLine = {
            id: 'p1-l001', artifact: false, source: 'ocr', family: 'sans', baseline: 90,
            block: 'p1-r0', role: 'P', region: { x0: 18, y0: 80, x1: 180, y1: 100 },
            items: [word('Scanned', 20, 60), { kind: 'space', text: ' ', x0: 60, x1: 63, face: 'sans-regular', size: 8 }, word('body', 63, 95)],
            text: 'Scanned body'
        };
        const plan = { pages: [{ page: 1, width: 200, height: 200, viewportTransform: [1, 0, 0, -1, 0, 200], kind: 'vector', lines: [ocrLine] }] };
        const written = await writeTextLayer(fs.readFileSync(blank.pdfPath), plan, { tier: 'mid' });
        assert.ok(Buffer.from(written.bytes).includes('/ObjStm'), 'writer packs object dictionaries into compressed /ObjStm streams for fast VPS range reads');
        const layered = add('hybrid_layered', ['']);
        fs.writeFileSync(layered.pdfPath, Buffer.from(written.bytes));

        const page = await service.getPdfPage({ ...layered, page: 1 });
        const [placed] = page.blocks;
        assert.equal(placed.regions.length, 1, 'only ReaderTextLayer OCR region exists');
        const idxHeading = placed.text.indexOf('Heading One');
        const idxBody = placed.text.indexOf('Scanned body');
        const idxList = placed.text.indexOf('1. First numbered reference item');
        assert.ok(idxHeading >= 0 && idxBody > idxHeading && idxList > idxBody, placed.text);
        assert.equal(placed.words.find(w => w.text === '17')?.furniture, true, 'standalone 17 stays furniture');

        const makeNode = (nodeType, tag = '') => {
            const node = {
                nodeType, tag, className: '', dataset: {}, style: {}, childNodes: [], listeners: {},
                classList: { add(...c) { node.className = `${node.className} ${c.join(' ')}`.trim(); } },
                setAttribute(k, v) { node[k] = v; },
                append(...items) { for (const i of items) node.appendChild(typeof i === 'string' ? makeNode(3, i) : i); },
                appendChild(child) { child.parentElement = node; node.childNodes.push(child); return child; },
                replaceWith(next) { const i = node.parentElement.childNodes.indexOf(node); node.parentElement.childNodes[i] = next; next.parentElement = node.parentElement; },
                querySelectorAll: () => [],
                addEventListener(type, fn) { node.listeners[type] = fn; },
                get textContent() { return nodeType === 3 ? tag : node.childNodes.map(c => c.textContent).join(''); },
                set textContent(v) { if (nodeType === 3) tag = v; else { node.childNodes = []; if (v) node.append(v); } },
                get childElementCount() { return node.childNodes.filter(c => c.nodeType === 1).length; }
            };
            return node;
        };
        const fakeDoc = { createElement: tag => makeNode(1, tag), createTextNode: text => makeNode(3, text), getElementById: () => null };
        const root = renderNativePdfBlocks([placed], fakeDoc);
        const plainPage = root.childNodes[0].setPlain(true);
        const rows = [];
        const walk = n => {
            if (n.className?.includes('pdf-plain-row')) rows.push(n);
            for (const c of n.childNodes || []) walk(c);
        };
        walk(plainPage);
        const rowTexts = rows.map(r => r.textContent);
        assert.ok(rowTexts.some(t => t.includes('1.') && t.includes('First numbered reference item')), JSON.stringify(rowTexts));
        assert.ok(rowTexts.some(t => t.includes('Heading One') && !t.includes('First numbered')), JSON.stringify(rowTexts));
    } finally {
        await service.shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('opening a PDF with PDF.js leaves the caller\'s bytes usable, so the one-step text layer can write over them', async () => {
    const { openPdf } = await import('./text-layer/common.mjs');
    const { PDFDocument } = require('pdf-lib');
    // A Buffer owning its whole ArrayBuffer, as fs.readFile returns (PDF.js copies a view of a larger, pooled buffer).
    const source = pdf(['BT /F1 12 Tf 20 100 Td (Keeper) Tj ET']);
    const bytes = Buffer.from(Uint8Array.from(source).buffer);
    const length = bytes.length;
    const document = await openPdf(bytes);
    try {
        assert.equal(document.numPages, 1);
        assert.equal(bytes.buffer.detached, false, 'PDF.js must not take the caller\'s buffer');
        assert.equal(bytes.length, length);
        assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1, 'pdf-lib reads the same bytes afterwards');
    } finally {
        await document.loadingTask.destroy();
    }
});

test('extractVectorPage keeps visible white glyphs on dark banners while dropping white knockouts and white backgrounds', async () => {
    const { loadPdfjs, openPdf } = await import('./text-layer/common.mjs');
    const { extractVectorPage } = await import('./text-layer/vector.mjs');
    const pdfjs = await loadPdfjs();
    // Use non-rectangular glyph-like polygons (L-shapes) so axis-aligned rectangle rules don't confuse them with boxes.
    const glyphPath = (x, y) => `${x} ${y} m ${x + 5} ${y} l ${x + 5} ${y + 2} l ${x + 2} ${y + 2} l ${x + 2} ${y + 8} l ${x} ${y + 8} l f`;
    const bannerPage = [
        // Dark grey banner (#8c8c8c) with 4 white glyphs inside it
        '0.55 0.55 0.55 rg 10 150 180 24 re f',
        '1 1 1 rg',
        glyphPath(20, 158), glyphPath(30, 158), glyphPath(40, 158), glyphPath(50, 158),
        // Normal black body glyphs below the banner
        '0 0 0 rg',
        glyphPath(20, 110), glyphPath(30, 110), glyphPath(40, 110), glyphPath(50, 110),
        // White knockout square sitting on white paper over a thin black line (e.g. a diagram wheel)
        '0 0 0 RG 1 w 10 60 m 190 60 l S',
        '1 1 1 rg 80 55 12 12 re f',
        // White shape on pale #f2f2f2 fill (low contrast, e.g. diagram circle)
        '0.95 0.95 0.95 rg 10 10 180 30 re f',
        '1 1 1 rg', glyphPath(90, 20)
    ].join('\n');
    const whiteBackgroundOnlyPage = '1 1 1 rg 0 0 200 200 re f';
    const darkSlidePage = [
        '0.1 0.15 0.25 rg 0 0 200 200 re f',
        '1 1 1 rg',
        glyphPath(20, 120), glyphPath(30, 120), glyphPath(40, 120), glyphPath(50, 120)
    ].join('\n');

    const bytes = pdf([bannerPage, whiteBackgroundOnlyPage, darkSlidePage]);
    const document = await openPdf(bytes);
    try {
        const p1 = await document.getPage(1);
        const v1 = await extractVectorPage(p1, pdfjs.OPS);
        p1.cleanup();
        assert.equal(v1.lines.length, 2, 'keeps both the white banner line and black body line, dropping knockouts');
        assert.equal(v1.lines[0].glyphs.length, 4);
        assert.ok(v1.lines[0].glyphs.every(g => g.color === '#ffffff'));
        assert.equal(v1.lines[1].glyphs.length, 4);
        assert.ok(v1.lines[1].glyphs.every(g => g.color === '#000000'));

        const p2 = await document.getPage(2);
        const v2 = await extractVectorPage(p2, pdfjs.OPS);
        p2.cleanup();
        assert.equal(v2.lines.length, 0, 'full-page white fill alone stays empty so scanned pages are not misclassified');

        const p3 = await document.getPage(3);
        const v3 = await extractVectorPage(p3, pdfjs.OPS);
        p3.cleanup();
        assert.equal(v3.lines.length, 1, 'dark-background page with only white glyphs keeps its white text');
        assert.equal(v3.lines[0].glyphs.length, 4);
        assert.ok(v3.lines[0].glyphs.every(g => g.color === '#ffffff'));
    } finally {
        await document.loadingTask?.destroy?.();
    }
});

test('markDocumentPagination skips only cross-page repeating headers or sequential page numbers, never single-page or large titles', async () => {
    const { markDocumentPagination } = await import('./text-layer/pagination.mjs');
    const makeLine = (id, text, x0, x1, y, size = 10, extra = {}) => ({
        id, artifact: false, baseline: y + size, bbox: { x0, y0: y, x1, y1: y + size }, text,
        items: [{ kind: 'text', text, x0, x1, face: 'serif-regular', size }], ...extra
    });
    const bodyOf = p => [
        makeLine(`p${p}-b1`, 'First body line of the page.', 80, 480, 180, 10),
        makeLine(`p${p}-b2`, 'Second body line right below it.', 80, 480, 194, 10),
        makeLine(`p${p}-b3`, 'Third body line right below that.', 80, 480, 208, 10)
    ];

    // 1. Single-page document: never auto-skips even a top number + title (must stay read aloud).
    const single = [{
        page: 1, width: 600, height: 800,
        lines: [makeLine('p1-h1', '3', 80, 90, 90, 10), makeLine('p1-h2', 'Important Heading', 120, 300, 90, 10), ...bodyOf(1)]
    }];
    markDocumentPagination(single);
    assert.equal(single[0].lines[0].artifact, false, 'single-page number stays read aloud');
    assert.equal(single[0].lines[1].artifact, false, 'single-page heading stays read aloud');

    // 2. Multi-page document:
    //    - p1: large chapter opener title "3  Introduction" at top (MUST stay read aloud!) + standalone bottom "47" (sequential with 48..50!)
    //    - p2: top "48" + "Chapter 3: Finite Markov" (sequential + repeating!)
    //    - p3: top "3.1 Agent Interface" + "49" (sequential!)
    //    - p4: top "50" + "Chapter 3.: Finite Markov" (OCR punctuation drift still matches repeating + sequential!)
    //    - p5: top "1. Important first list item" tight to body + repeating unnumbered footer "Confidential Draft"
    //    - p6: repeating unnumbered footer "Confidential Draft" + ruby reading untouched
    const pages = [
        {
            page: 1, width: 600, height: 800,
            lines: [
                makeLine('p1-t1', '3', 80, 96, 95, 18),
                makeLine('p1-t2', 'Introduction', 110, 320, 95, 18),
                ...bodyOf(1),
                makeLine('p1-bot', '47', 290, 310, 730, 11)
            ]
        },
        {
            page: 2, width: 600, height: 800,
            lines: [
                makeLine('p2-n', '48', 80, 95, 95, 10),
                makeLine('p2-h', 'Chapter 3: Finite Markov', 320, 500, 95, 10),
                ...bodyOf(2)
            ]
        },
        {
            page: 3, width: 600, height: 800,
            lines: [
                makeLine('p3-h', '3.1 Agent Interface', 80, 260, 95, 10),
                makeLine('p3-n', '49', 485, 500, 95, 10),
                ...bodyOf(3)
            ]
        },
        {
            page: 4, width: 600, height: 800,
            lines: [
                makeLine('p4-n', '50', 80, 95, 95, 10),
                makeLine('p4-h', 'Chapter 3.: Finite Markov', 320, 500, 95, 10),
                ...bodyOf(4)
            ]
        },
        {
            page: 5, width: 600, height: 800,
            lines: [
                makeLine('p5-list', '1. Important first list item', 80, 320, 166, 10),
                ...bodyOf(5),
                makeLine('p5-foot', 'Confidential Draft', 220, 380, 735, 9)
            ]
        },
        {
            page: 6, width: 600, height: 800,
            lines: [
                ...bodyOf(6),
                makeLine('p6-ruby', 'かな', 100, 120, 172, 6, { artifact: true, ruby: true }),
                makeLine('p6-foot', 'Confidential Draft', 220, 380, 735, 9)
            ]
        }
    ];
    markDocumentPagination(pages);

    const byId = id => pages.flatMap(p => p.lines).find(l => l.id === id);
    assert.equal(byId('p1-t1').artifact, false, 'large chapter number stays read aloud');
    assert.equal(byId('p1-t2').artifact, false, 'large chapter title stays read aloud');
    assert.equal(byId('p1-bot').artifact, true, 'standalone bottom page number sequential with top 48..50 is marked');
    assert.equal(byId('p2-n').artifact, true);
    assert.equal(byId('p2-h').artifact, true);
    assert.equal(byId('p3-h').artifact, true);
    assert.equal(byId('p3-n').artifact, true);
    assert.equal(byId('p4-n').artifact, true);
    assert.equal(byId('p4-h').artifact, true);
    assert.equal(byId('p5-list').artifact, false, 'body-adjacent list item is never skipped');
    assert.equal(byId('p5-foot').artifact, true, 'repeating unnumbered footer is marked');
    assert.equal(byId('p6-foot').artifact, true, 'repeating unnumbered footer is marked');
    assert.equal(byId('p6-ruby').artifact, true, 'ruby artifact stays intact');
    assert.equal(byId('p6-ruby').pagination, undefined);
    assert.equal(byId('p2-b1').artifact, false, 'body lines stay read aloud');

    // Re-running on a single page resets prior auto-marked pagination flags cleanly without touching ruby.
    markDocumentPagination([pages[5]]);
    assert.equal(byId('p6-foot').artifact, false, 'pagination flag resets cleanly when re-evaluated without peers');
    assert.equal(byId('p6-ruby').artifact, true, 'ruby artifact survives pagination reset');
});

test('markDocumentPagination prioritizes DocLayout pagination labels without %22/gap limits while still requiring cross-page proof', async () => {
    const { markDocumentPagination } = await import('./text-layer/pagination.mjs');
    const makeLine = (id, text, x0, x1, y, size = 10, extra = {}) => ({
        id, artifact: false, baseline: y + size, bbox: { x0, y0: y, x1, y1: y + size }, text,
        items: [{ kind: 'text', text, x0, x1, face: 'serif-regular', size }], ...extra
    });
    // Tight-margin layout: running head sits at y=200 (25% down the page, outside 22%) and only 14 pt above body
    // (tighter than geometric margin-gap 1.6×10 = 16 pt), yet DocLayout labels it "header" (plus unlabeled bare "12").
    const bodyOf = (p, startY = 214) => [
        makeLine(`p${p}-b1`, 'First body line right under tight header.', 80, 480, startY, 10),
        makeLine(`p${p}-b2`, 'Second body line right below it.', 80, 480, startY + 14, 10),
        makeLine(`p${p}-b3`, 'Third body line right below that.', 80, 480, startY + 28, 10)
    ];
    const pages = [
        {
            page: 1, width: 600, height: 800,
            lines: [
                makeLine('p1-n', '12', 80, 96, 200, 10), // unlabeled bare page number on same baseline as header
                makeLine('p1-h', 'Tight Margin Book Title', 260, 480, 200, 10, { layoutLabel: 'header' }),
                ...bodyOf(1),
                // Single-page DocLayout false positive (e.g. a banner mislabeled header_image): MUST stay read aloud!
                makeLine('p1-fp', 'Example 3.3 Recycling Robot', 80, 320, 400, 10, { layoutLabel: 'header_image' }),
                // Footer labeled by DocLayout without margin gap (right under body).
                makeLine('p1-f', 'Internal Draft', 220, 380, 256, 9, { layoutLabel: 'footer' })
            ]
        },
        {
            page: 2, width: 600, height: 800,
            lines: [
                makeLine('p2-n', '13', 80, 96, 200, 10, { layoutLabel: 'number' }),
                makeLine('p2-h', 'Tight Margin Book Title', 260, 480, 200, 10, { layoutLabel: 'header' }),
                ...bodyOf(2),
                // Body line sharing baseline with a marginal number must NOT be swallowed.
                makeLine('p2-m', '14', 40, 56, 400, 10, { layoutLabel: 'number' }),
                makeLine('p2-mb', 'Important body paragraph beside margin note.', 80, 480, 400, 10),
                makeLine('p2-f', 'Internal Draft', 220, 380, 256, 9, { layoutLabel: 'footer' })
            ]
        },
        {
            page: 3, width: 600, height: 800,
            lines: [
                // Large title mislabeled "header" on two pages still rejected by 1.18× body size guard.
                makeLine('p3-big', 'Repeated Big Banner', 80, 360, 60, 16, { layoutLabel: 'header' }),
                ...bodyOf(3, 180)
            ]
        },
        {
            page: 4, width: 600, height: 800,
            lines: [
                makeLine('p4-big', 'Repeated Big Banner', 80, 360, 60, 16, { layoutLabel: 'header' }),
                ...bodyOf(4, 180)
            ]
        }
    ];
    markDocumentPagination(pages);
    const byId = id => pages.flatMap(p => p.lines).find(l => l.id === id);
    assert.equal(byId('p1-n').artifact, true, 'bare page number sharing baseline with DocLayout header is marked');
    assert.equal(byId('p1-h').artifact, true, 'DocLayout header beyond 22% and tight gap is marked when repeating');
    assert.equal(byId('p2-n').artifact, true);
    assert.equal(byId('p2-h').artifact, true);
    assert.equal(byId('p1-f').artifact, true, 'DocLayout footer with tight gap is marked when repeating');
    assert.equal(byId('p2-f').artifact, true);
    assert.equal(byId('p1-fp').artifact, false, 'single-page DocLayout header false positive stays read aloud');
    assert.equal(byId('p2-mb').artifact, false, 'body line sharing baseline with marginal DocLayout number stays read aloud');
    assert.equal(byId('p3-big').artifact, false, 'oversized text (>1.18x body) stays read aloud even with DocLayout header');
    assert.equal(byId('p4-big').artifact, false);

    // A page whose body is a small-print inset (a scanned book page, 6.5 pt) keeps its 9.7 pt folio a folio: the size
    // guard measures against the document's body, not only that page's.
    const inset = [5, 6, 7].map(p => ({
        page: p, width: 600, height: 800,
        lines: [
            ...(p === 6
                ? [makeLine('p6-s1', 'Small print inset line one.', 80, 480, 180, 6.5), makeLine('p6-s2', 'Small print inset line two.', 80, 480, 190, 6.5), makeLine('p6-s3', 'Small print inset line three.', 80, 480, 200, 6.5)]
                : bodyOf(p, 180)),
            makeLine(`p${p}-pg`, `Page ${p} / 16`, 260, 340, 760, p === 6 ? 9.7 : 9.7, { layoutLabel: 'number' })
        ]
    }));
    markDocumentPagination(inset);
    assert.deepEqual(inset.map(p => p.lines.at(-1).artifact), [true, true, true], 'folio on a small-print inset page is still a folio');
});

test('native-text PDFs detect cross-page repeating headers and page numbers visibly as aria-hidden furniture in reader and EPUB', async () => {
    const { pathToFileURL } = require('url');
    const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
    const { extractNativePdfPage } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-graphics.mjs')).href);
    const { renderNativePdfBlocks } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-reader.js')).href);
    const { blocksText } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-layout-core.mjs')).href);
    const { buildEdition } = require('./pdf-epub');
    const canvasModule = require('@napi-rs/canvas');
    for (const name of ['DOMMatrix', 'Path2D', 'ImageData']) globalThis[name] ||= canvasModule[name];
    const fonts = path.dirname(require.resolve('pdfjs-dist/package.json')) + '/';

    // 3-page untagged native-text PDF (200x200 pt): repeating header + sequential "Page N / 3" footer, plus unique body.
    const pageStream = (header, bodyLine, footer) => [
        header ? `BT /F1 5 Tf 12 188 Td (${header}) Tj ET` : '',
        `BT /F1 6 Tf 12 145 Td (${bodyLine}) Tj ET`,
        `BT /F1 6 Tf 12 135 Td (Second body line with unique prose content.) Tj ET`,
        `BT /F1 6 Tf 12 125 Td (Third body line establishing body pitch.) Tj ET`,
        footer ? `BT /F1 5 Tf 80 12 Td (${footer}) Tj ET` : ''
    ].filter(Boolean).join('\n');

    const task = pdfjs.getDocument({
        data: new Uint8Array(pdf([
            pageStream('Example 3.3 Recycling Robot', 'First page opening paragraph text.', 'Page 1 / 3'),
            pageStream('Chapter 3: Finite Markov', 'Second page main discussion text.', 'Page 2 / 3'),
            pageStream('Chapter 3: Finite Markov', 'Third page concluding paragraph text.', 'Page 3 / 3')
        ])),
        standardFontDataUrl: fonts + 'standard_fonts/', cMapUrl: fonts + 'cmaps/', cMapPacked: true, fontExtraProperties: true
    });
    const document = await task.promise;
    try {
        const extracted = [];
        for (let n = 1; n <= 3; n++) {
            const page = await document.getPage(n);
            const res = await extractNativePdfPage(page, document, {
                OPS: pdfjs.OPS, viewport: page.getViewport({ scale: 1.5 }),
                createCanvas: canvasModule.createCanvas, imageUrl: async () => `region-${n}`
            });
            if (res.canvas) { res.canvas.width = 0; res.canvas.height = 0; }
            assert.equal(validBlocks(res.blocks, blocksText(res.blocks)), true, `page ${n} blocks validate`);
            extracted.push({ page: n, width: 300, blocks: res.blocks });
        }
        // Page 1: non-repeating top title stays body; sequential footer "Page 1 / 3" becomes furniture.
        assert.deepEqual(extracted[0].blocks.filter(b => b.furniture).map(b => b.text), ['Page 1 / 3']);
        assert.ok(blocksText(extracted[0].blocks).includes('Example 3.3 Recycling Robot'));
        assert.ok(!blocksText(extracted[0].blocks).includes('Page 1 / 3'));
        // Pages 2 & 3: repeating header AND sequential footer are furniture; body stays read aloud.
        assert.deepEqual(extracted[1].blocks.filter(b => b.furniture).map(b => b.text), ['Chapter 3: Finite Markov', 'Page 2 / 3']);
        assert.deepEqual(extracted[2].blocks.filter(b => b.furniture).map(b => b.text), ['Chapter 3: Finite Markov', 'Page 3 / 3']);
        assert.ok(!blocksText(extracted[1].blocks).includes('Chapter 3: Finite Markov'));
        assert.ok(blocksText(extracted[1].blocks).includes('Second page main discussion text.'));

        // Reader DOM: furniture renders visibly with aria-hidden="true", sideways overflow, and no dataset.ttsText.
        const makeEl = tag => {
            const el = { tagName: tag.toUpperCase(), className: '', style: {}, dataset: {}, childNodes: [], attrs: {},
                classList: { add(...c) { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...c])].join(' '); } },
                setAttribute(k, v) { el.attrs[k] = String(v); },
                appendChild(c) { el.childNodes.push(c); return c; },
                get textContent() { return el._text ?? el.childNodes.map(c => c.textContent || '').join(''); },
                set textContent(v) { el._text = String(v); }
            };
            return el;
        };
        const dom = renderNativePdfBlocks(extracted[1].blocks, { createElement: makeEl });
        const furnitureEls = dom.childNodes.filter(n => n.className.includes('pdf-native-furniture'));
        assert.equal(furnitureEls.length, 2, 'header and footer render visibly in reader DOM');
        for (const el of furnitureEls) {
            assert.equal(el.attrs['aria-hidden'], 'true');
            assert.equal(el.dataset.ttsText, undefined);
            assert.ok(el.childNodes.some(c => c.className === 'pdf-placed-overflow'));
        }
        assert.equal(furnitureEls[0].textContent, 'Chapter 3: Finite Markov');
        assert.equal(furnitureEls[1].textContent, 'Page 2 / 3');

        // EPUB: furniture paragraphs carry aria-hidden="true" and stay visible.
        const { epub } = await buildEdition({ id: 'native-pag', title: 'Native Pag', pages: extracted, readAsset: async () => Buffer.alloc(0) });
        const page2Html = await new Promise((resolve, reject) => {
            yauzl.fromBuffer(epub, { lazyEntries: true }, (err, zip) => {
                if (err) return reject(err);
                zip.readEntry();
                zip.on('entry', entry => {
                    if (entry.fileName !== 'OEBPS/page-0002.xhtml') return zip.readEntry();
                    zip.openReadStream(entry, (e, stream) => {
                        if (e) return reject(e);
                        const chunks = [];
                        stream.on('data', d => chunks.push(d));
                        stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                    });
                });
            });
        });
        assert.match(page2Html, /<p aria-hidden="true"[^>]*><span[^>]*>Chapter 3: Finite Markov<\/span><\/p>/);
        assert.match(page2Html, /<p aria-hidden="true"[^>]*><span[^>]*>Page 2 \/ 3<\/span><\/p>/);
    } finally {
        await task.destroy();
    }
});

test('stroked zero-height footnote rules, right-aligned recto folios, and source spacing with rules/images work end to end', async () => {
    const { pathToFileURL } = require('url');
    const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
    const { extractNativePdfPage } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-graphics.mjs')).href);
    const { renderNativePdfBlocks, positionNativeBlocks } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-reader.js')).href);
    const { blocksText } = await import(pathToFileURL(path.join(__dirname, '..', 'reader-core', 'pdf-layout-core.mjs')).href);
    const { buildEdition } = require('./pdf-epub');
    const canvasModule = require('@napi-rs/canvas');
    for (const name of ['DOMMatrix', 'Path2D', 'ImageData']) globalThis[name] ||= canvasModule[name];
    const fonts = path.dirname(require.resolve('pdfjs-dist/package.json')) + '/';

    // 3-page PDF (200x200 pt): page 1 has a zero-height stroked footnote rule between body and footnotes;
    // pages 1..3 carry alternating verso (left) and recto (right) sequential page numbers 10, 11, 12.
    const page1 = [
        'BT /F1 6 Tf 12 165 Td (Body paragraph line one running across the main column measure.) Tj ET',
        'BT /F1 6 Tf 12 155 Td (Body paragraph line two finishing just above the footnote divider.) Tj ET',
        'q 0 0 0 RG 0.5 w 12 135 m 95 135 l S Q',
        'BT /F1 5 Tf 12 120 Td (1 Footnote text directly beneath the horizontal separator rule.) Tj ET',
        'BT /F1 5 Tf 12 14 Td (10) Tj ET'
    ].join('\n');
    const page2 = [
        'BT /F1 6 Tf 12 165 Td (Second page body line one running across the full prose measure.) Tj ET',
        'BT /F1 6 Tf 12 155 Td (Second page body line two establishing the right column edge.) Tj ET',
        'BT /F1 5 Tf 178 14 Td (11) Tj ET'
    ].join('\n');
    const page3 = [
        'BT /F1 6 Tf 12 165 Td (Third page body line one running across the full prose measure.) Tj ET',
        'BT /F1 6 Tf 12 155 Td (Third page body line two closing the sequence.) Tj ET',
        'BT /F1 5 Tf 12 14 Td (12) Tj ET'
    ].join('\n');

    const task = pdfjs.getDocument({
        data: new Uint8Array(pdf([page1, page2, page3])),
        standardFontDataUrl: fonts + 'standard_fonts/', cMapUrl: fonts + 'cmaps/', cMapPacked: true, fontExtraProperties: true
    });
    const document = await task.promise;
    try {
        const pages = [];
        for (let n = 1; n <= 3; n++) {
            const page = await document.getPage(n);
            const vp = page.getViewport({ scale: 2 });
            const res = await extractNativePdfPage(page, document, {
                OPS: pdfjs.OPS, viewport: vp,
                createCanvas: canvasModule.createCanvas, imageUrl: async () => `region-${n}`
            });
            if (res.canvas) { res.canvas.width = 0; res.canvas.height = 0; }
            assert.equal(validBlocks(res.blocks, blocksText(res.blocks)), true, `page ${n} valid`);
            pages.push({ page: n, width: Math.ceil(vp.width), height: Math.ceil(vp.height), blocks: res.blocks });
        }
        // Page 1: body -> rule -> footnote -> left folio; zero-height stroked rule recovered without image crop.
        const p1Types = pages[0].blocks.map(b => b.type);
        assert.deepEqual(p1Types, ['text', 'rule', 'text', 'text']);
        const ruleBlock = pages[0].blocks[1];
        assert.ok(ruleBlock.bbox.x1 - ruleBlock.bbox.x0 > 120 && ruleBlock.bbox.x1 - ruleBlock.bbox.x0 < 220,
            `rule width matches stroked line (${ruleBlock.bbox.x1 - ruleBlock.bbox.x0})`);
        assert.ok(ruleBlock.bbox.y1 - ruleBlock.bbox.y0 <= 6, 'rule remains thin');

        // Page 2 (recto): sequential folio 11 is furniture and flush right.
        const rectoFolio = pages[1].blocks.find(b => b.text === '11');
        assert.equal(rectoFolio?.furniture, true);
        assert.equal(rectoFolio?.align, 'right');

        // Reader DOM + positionNativeBlocks: rule renders as aria-hidden <hr>, recto folio has pdf-text-right,
        // and source spacing grid activates cleanly on pages containing rules and standalone images.
        const makeEl = tag => {
            const classes = new Set();
            const el = {
                tagName: tag.toUpperCase(), style: { removeProperty(k) { delete this[k]; }, setProperty(k, v) { this[k] = v; } },
                dataset: {}, childNodes: [], attrs: {},
                get children() { return this.childNodes; },
                get className() { return [...classes].join(' '); },
                set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
                classList: {
                    add(...c) { c.forEach(x => classes.add(x)); },
                    toggle(c, force) { const on = force === undefined ? !classes.has(c) : Boolean(force); if (on) classes.add(c); else classes.delete(c); return on; },
                    contains(c) { return classes.has(c); }
                },
                setAttribute(k, v) { el.attrs[k] = String(v); },
                appendChild(c) { el.childNodes.push(c); return c; },
                get textContent() { return el._text ?? el.childNodes.map(c => c.textContent || '').join(''); },
                set textContent(v) { el._text = String(v); }
            };
            return el;
        };
        const p1Dom = renderNativePdfBlocks(pages[0].blocks, { createElement: makeEl });
        const hr = p1Dom.childNodes.find(n => n.tagName === 'HR');
        assert.ok(hr, 'rule renders as <hr>');
        assert.equal(hr.className, 'pdf-source-rule');
        assert.equal(hr.attrs['aria-hidden'], 'true');
        assert.match(hr.style.width, /%$/);
        positionNativeBlocks(p1Dom, pages[0]);
        assert.equal(p1Dom.classList.contains('pdf-source-spacing'), true, 'source spacing enables on page with rule');

        const p2Dom = renderNativePdfBlocks(pages[1].blocks, { createElement: makeEl });
        const folioEl = p2Dom.childNodes.find(n => n.textContent === '11');
        assert.ok(folioEl.classList.contains('pdf-text-right'), 'recto folio gets pdf-text-right');

        // EPUB output carries <hr class="source-rule"> and right-aligned folio.
        const { epub } = await buildEdition({ id: 'rule-recto', title: 'Rule Recto', pages, readAsset: async () => Buffer.alloc(0) });
        const readEntry = name => new Promise((resolve, reject) => {
            yauzl.fromBuffer(epub, { lazyEntries: true }, (err, zip) => {
                if (err) return reject(err);
                zip.readEntry();
                zip.on('entry', entry => {
                    if (entry.fileName !== name) return zip.readEntry();
                    zip.openReadStream(entry, (e, stream) => {
                        if (e) return reject(e);
                        const chunks = [];
                        stream.on('data', d => chunks.push(d));
                        stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                    });
                });
            });
        });
        assert.match(await readEntry('OEBPS/page-0001.xhtml'), /<hr class="source-rule"[^>]*aria-hidden="true"\/>/);
        assert.match(await readEntry('OEBPS/page-0002.xhtml'), /<p aria-hidden="true"[^>]*text-align:\s*right[^>]*><span[^>]*>11<\/span><\/p>/);
    } finally {
        await task.destroy();
    }
});
