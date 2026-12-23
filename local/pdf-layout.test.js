'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { nativeBlocks, nativePdfLinks, blocksText, validBlocks } = require('../reader-core/pdf-layout-core.mjs');

function consistent(blocks) {
    assert.equal(validBlocks(blocks, blocksText(blocks)), true);
    // (A picture's side text, the blocks after it, keeps its rows too.)
    const side = new Set(blocks.flatMap((block, k) => block.beside ? blocks.slice(k + 1, k + 1 + block.beside) : []));
    for (const block of blocks.filter(block => block.type === 'text')) {
        assert.equal(block.runs.map(run => run.text).join(''), block.text);
        // (A centred block keeps the source's break after a short row.)
        if (block.align !== 'center' && !side.has(block)) assert.doesNotMatch(block.text, /\n/);
    }
}


test('wrapped discretionary and true compound hyphens are distinguished by page vocabulary', () => {
    const blocks = nativeBlocks({ items: [
        item('Here reinforcement learning is discussed using rein-', 100, 800, 10, 330),
        item('forcement concepts.', 100, 787, 10, 130),
        item('Another example illustrates the k-armed problem using k-', 100, 720, 10, 330),
        item('armed actions.', 100, 707, 10, 130),
        item('The final example contains a source discretionary soft\u00ad', 100, 640, 10, 330),
        item('ware word.', 100, 627, 10, 130)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => block.text), [
        'Here reinforcement learning is discussed using reinforcement concepts.',
        'Another example illustrates the k-armed problem using k-armed actions.',
        'The final example contains a source discretionary software word.'
    ]);
    consistent(blocks);
});

test('source paragraph indentation is preserved only when actually present in layout', () => {
    const blocks = nativeBlocks({ items: [
        item('Chapter One', 200, 850, 16, 100),
        item('First paragraph starts flush with column edge and continues', 100, 800, 10, 320),
        item('down to the second line of the first paragraph.', 100, 785, 10, 260),
        item('Second paragraph starts with a real indent.', 120, 750, 10, 240),
        item('Its continuation line wraps back to column margin.', 100, 735, 10, 280),
        item('Third paragraph also starts with an indent.', 120, 700, 10, 240),
        item('And continues here normally.', 100, 685, 10, 160)
    ] }, viewport);
    assert.deepEqual(blocks.map(b => b.indented), [undefined, undefined, true, true]);
    consistent(blocks);
});

test('a centred page reflows a wrapped paragraph and keeps the break after a short row, centred and never indented', () => {
    // A copyright page: rows share a centre, not a left edge; the wrapped notice runs on, its heading and a two-row
    // imprint keep their rows; rows further apart than the row spacing stay apart.
    const centred = (text, y, width) => item(text, 300 - width / 2, y, 10, width);
    const blocks = nativeBlocks({ items: [
        centred('For Holly', 880, 50),
        centred('Published by', 850, 80),
        centred('First published 2008', 830, 130),
        centred('All rights reserved', 800, 90),
        item('No part of this publication may be reproduced, stored in a', 100, 787, 10, 400),
        item('system, or transmitted, in any form or by any means, electronic,', 102, 774, 10, 396),
        item('mechanical, photocopying, recording or otherwise, without the prior', 101, 761, 10, 398),
        centred('permission of the publishers.', 748, 140),
        centred('Printed and bound in Great Britain', 715, 180),
        centred('by CPI Antony Rowe, Chippenham, Wiltshire', 702, 230),
        centred('British Library Cataloguing in Publication Data', 670, 260),
        centred('ISBN-13: 978 1 86189 403 8', 640, 150)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.align, block.indented]), [
        ['For Holly', 'center', undefined], ['Published by', 'center', undefined], ['First published 2008', 'center', undefined],
        ['All rights reserved\nNo part of this publication may be reproduced, stored in a system, or transmitted, in any form or by any means, ' +
            'electronic, mechanical, photocopying, recording or otherwise, without the prior permission of the publishers.', 'center', undefined],
        ['Printed and bound in Great Britain\nby CPI Antony Rowe, Chippenham, Wiltshire', 'center', undefined],
        ['British Library Cataloguing in Publication Data', 'center', undefined], ['ISBN-13: 978 1 86189 403 8', 'center', undefined]
    ]);
    consistent(blocks);
});

test('a centred contents page keeps each entry apart: a row ending in its page number ends it, numbered rows are no code', () => {
    const centred = (text, y, width) => item(text, 300 - width / 2, y, 10, width);
    const blocks = nativeBlocks({ items: [
        centred('Introduction 7', 860, 90),
        centred('1 The Ancient World: Origins of the Vampire 19', 845, 330),
        centred('2 The Vampire in Prehistory: Early Ideas on', 830, 300),
        centred('Death and Burial 31', 815, 140),
        centred('3 Historical Roots: The Vampire in the Middle Ages 41', 800, 400),
        centred('4 Vampiric Haunts #1: Transylvania, Romania 53', 785, 340),
        centred('5 The Historical Dracula: Vlad III Tepes 77', 770, 310),
        centred('Index 232', 740, 70)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.align, block.preserveWhitespace]), [
        ['Introduction 7', 'center', undefined], ['1 The Ancient World: Origins of the Vampire 19', 'center', undefined],
        ['2 The Vampire in Prehistory: Early Ideas on\nDeath and Burial 31', 'center', undefined],
        ['3 Historical Roots: The Vampire in the Middle Ages 41', 'center', undefined],
        ['4 Vampiric Haunts #1: Transylvania, Romania 53', 'center', undefined],
        ['5 The Historical Dracula: Vlad III Tepes 77', 'center', undefined], ['Index 232', 'center', undefined]
    ]);
    consistent(blocks);
});

test('contents entries recover their right column in reading order without speaking the leader dots', () => {
    const blocks = nativeBlocks({ items: [
        item('Preface .....', 20, 820, 10, 85),
        item('Introduction', 20, 795, 10, 110),
        item('Part One', 175, 750, 16, 90),
        item('..... ix', 358, 820, 10, 42),
        item('1', 392, 795, 10, 8),
        item('Chapter one', 20, 720, 10, 130),
        item('. . . · ·', 160, 720, 5, 200),
        item('32', 384, 720, 10, 16)
    ] }, viewport, [{ page: 32, bbox: { x0: 384, y0: 168, x1: 400, y1: 182 } }]);
    assert.deepEqual(blocks.map(block => block.text), ['Preface ix', 'Introduction 1', 'Part One', 'Chapter one 32']);
    assert.equal(blocks.filter(block => block.runs.at(-1).tocNumber).length, 3);
    assert.equal(blocks.at(-1).runs.at(-1).link?.page, 32);
    consistent(blocks);
});

test('an ordinary number column and a stray ellipsis do not form a table of contents', () => {
    const blocks = nativeBlocks({ items: [
        item('Read more ...', 20, 860, 12, 80),
        item('East', 20, 810, 10, 50), item('West', 20, 780, 10, 50),
        item('12', 380, 810, 10, 20), item('87', 380, 780, 10, 20)
    ] }, viewport);
    assert.equal(blocks.some(block => block.runs.some(run => run.tocNumber)), false);
    consistent(blocks);
});

test('a one-column page drawn body first reads top to bottom', () => {
    const blocks = nativeBlocks({ items: [
        item('Belief in vampires is well documented throughout history, from', 100, 500, 10, 330),
        item('the shores of Ancient Greece and Rome to the deserts of Egypt.', 100, 487, 10, 330),
        item('Introduction', 160, 800, 20, 200),
        item('For, let me tell you, he is known everywhere that men have been.', 110, 770, 10, 310),
        item('Abraham Van Helsing in Dracula', 190, 757, 10, 150),
        item('7', 210, 100, 10, 8)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => block.text.slice(0, 12)), ['Introduction', 'For, let me ', 'Belief in va', '7']);
    consistent(blocks);
});

test('an epigraph in a face with a smaller x-height reads smaller than the body, as in its source', () => {
    // Mrs Eaves 10 pt over Caslon 10.5 pt: x-heights 0.352 and 0.432, so the epigraph looks some 78% of the body.
    const quote = (text, y) => ({ ...item(text, 120, y, 10, 300), fontName: 'quote' });
    const blocks = nativeBlocks({ items: [
        quote('For, let me tell you, he is known everywhere that men have been.', 800),
        item('Belief in vampires is well documented throughout history, from', 100, 700, 10.5, 340),
        item('the shores of Ancient Greece and Rome to the wind-swept deserts.', 100, 686, 10.5, 340)
    ], styles: { body: { xHeight: 0.432 }, quote: { xHeight: 0.352 } } }, viewport);
    const scales = blocks.map(block => block.runs[0].fontScale);
    assert.equal(scales[1], 1);
    assert.ok(Math.abs(scales[0] - 10 / 10.5 * 0.352 / 0.432) < 0.01, String(scales[0]));
});

test('right-to-left rows read right to left with spaces from the gaps, and a short last row stays in its paragraph', () => {
    // As the text layer writes Hebrew: one item per word, drawn right to left, PDF.js gives each its direction and
    // keeps no space items between them; the number is a left-to-right item inside the row.
    const rows = [['מערכת', 'ההפעלה', 'מתווכת', 'בין'], ['החומרה', 'לבין', '2024', 'היישומים'], ['ניהול', 'הזיכרון.']];
    const items = rows.flatMap((words, row) => words.map((word, k) => ({
        ...item(word, 340 - 64 * k, 800 - 15 * row, 10, 60, k === words.length - 1), dir: /\d/.test(word) ? 'ltr' : 'rtl'
    })));
    const blocks = nativeBlocks({ items }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.dir, block.indented]),
        [['מערכת ההפעלה מתווכת בין החומרה לבין 2024 היישומים ניהול הזיכרון.', 'rtl', undefined]]);
    consistent(blocks);
});

const viewport = { scale: 1, transform: [1, 0, 0, -1, 0, 900] };
function item(str, x, y, size, width, hasEOL = true) {
    return { str, transform: [size, 0, 0, size, x, y], width, height: size, hasEOL, fontName: 'body' };
}

test('native PDF font heights preserve title, caption, footer and mixed-font prose ratios', () => {
    const blocks = nativeBlocks({ items: [
        item('Title', 100, 850, 25, 80),
        item('Here are many words in ordinary body prose', 100, 750, 10, 220, false),
        item(' BIG', 320, 750, 20, 40, false),
        item(' ending', 360, 750, 10, 50),
        item('Wrapped continuation with normal body text', 100, 737, 10, 310),
        item('Small caption', 100, 650, 7, 60),
        item('25', 250, 40, 8, 10)
    ], styles: { body: { ascent: 0.8 } } }, viewport);
    assert.equal(blocks.length, 4);
    assert.equal(blocks[0].runs[0].fontScale, 2.5);
    assert.equal(blocks[1].text, 'Here are many words in ordinary body prose BIG ending Wrapped continuation with normal body text');
    assert.ok(blocks[1].runs.some(run => run.text === ' BIG' && run.fontScale === 2));
    assert.equal(blocks[2].runs[0].fontScale, 0.7);
    assert.equal(blocks[3].runs[0].fontScale, 0.8);
    assert.deepEqual(blocks[0].bbox, { x0: 100, y0: 30, x1: 180, y1: 55 });
    consistent(blocks);
});

test('column reading order is retained without interleaving equal-y rows', () => {
    const blocks = nativeBlocks({ items: [
        item('Left column first', 20, 800, 10, 100),
        item('Left column next', 20, 787, 10, 100),
        item('Right column first', 200, 800, 10, 100),
        item('Right column next', 200, 787, 10, 100)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => block.text), ['Left column first Left column next', 'Right column first Right column next']);
    consistent(blocks);
});

test('a list item\'s rows wrapping to its text after the marker are one paragraph; the next item is another', () => {
    // As Word writes a numbered list: the number, then the item's text at a tab stop its wrapped rows return to.
    const blocks = nativeBlocks({ items: [
        item('1.', 20, 800, 10, 9, false), item('First item that runs right across the whole column of', 34, 800, 10, 300),
        item('the page and wraps under its own text.', 34, 787, 10, 200),
        item('2.', 20, 774, 10, 9, false), item('Second item fills its row right across the column too,', 34, 774, 10, 300),
        item('3.', 20, 761, 10, 9, false), item('Third item.', 34, 761, 10, 60),
        item('• A bullet item running right across the whole column as well', 20, 740, 10, 314),
        item('with its hanging row.', 31, 727, 10, 120)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.indented]), [
        ['1. First item that runs right across the whole column of the page and wraps under its own text.', undefined],
        ['2. Second item fills its row right across the column too,', undefined],
        ['3. Third item.', undefined],
        ['• A bullet item running right across the whole column as well with its hanging row.', undefined]
    ]);
    consistent(blocks);
});

test('linked native PDF rows keep their line breaks and resolve safe internal destinations', async () => {
    const page = {
        getViewport: () => ({ transform: [1, 0, 0, -1, 0, 900] }),
        getAnnotations: async () => [
            { subtype: 'Link', rect: [99, 798, 221, 810], dest: [{ num: 3, gen: 0 }, 'XYZ', 0, 0, null] },
            { subtype: 'Link', rect: [99, 781, 231, 793], url: 'https://example.org/' },
            { subtype: 'Link', rect: [99, 764, 231, 776], url: 'javascript:alert(1)' }
        ]
    };
    const pdfDocument = { numPages: 4, getPageIndex: async reference => reference.num - 1 };
    const links = await nativePdfLinks(page, pdfDocument);
    assert.deepEqual(links.map(({ page: destination, url }) => destination ?? url), [3, 'https://example.org/']);

    const blocks = nativeBlocks({ items: [
        item('First linked chapter', 100, 800, 10, 120),
        item('Second linked chapter', 100, 783, 10, 130)
    ] }, viewport, links);
    assert.deepEqual(blocks.map(block => block.text), ['First linked chapter', 'Second linked chapter']);
    assert.deepEqual(blocks.map(block => block.runs[0].link), [{ page: 3 }, { url: 'https://example.org/' }]);
    consistent(blocks);
});

test('equal-size native runs preserve face, family, italic and numeric weight boundaries', () => {
    const styles = {
        regular: { sourceFontName: 'ABCDEF+Book-Regular', fontFamily: 'serif', fontStyle: 'normal', fontWeight: 400 },
        italic: { sourceFontName: 'ABCDEF+Book-Italic', fontFamily: 'serif', fontStyle: 'italic', fontWeight: 400 },
        bold: { sourceFontName: 'ABCDEF+Book-Bold', fontFamily: 'serif', fontStyle: 'normal', fontWeight: 700 },
        other: { sourceFontName: 'GHIJKL+Other-Regular', fontFamily: 'sans-serif', fontStyle: 'normal', fontWeight: 400 },
        oblique: { sourceFontName: 'GHIJKL+Other-Oblique', fontFamily: 'sans-serif', fontStyle: 'oblique', fontWeight: 450 }
    };
    const faces = ['regular', 'regular', 'italic', 'bold', 'other', 'oblique'];
    const words = ['Ordinary', 'text', 'emphasis', 'strong', 'different', 'slanted'];
    const blocks = nativeBlocks({ items: words.map((word, index) => ({
        ...item(word, 100 + index * 60, 800, 10, 59, index === words.length - 1),
        fontName: faces[index]
    })), styles }, viewport);
    assert.equal(blocks[0].text, words.join(' '));
    assert.deepEqual(blocks[0].runs, [
        { type: 'text', text: 'Ordinary text', fontScale: 1, fontName: styles.regular.sourceFontName, fontFamily: 'serif', fontStyle: 'normal', fontWeight: 400 },
        { type: 'text', text: ' emphasis', fontScale: 1, fontName: styles.italic.sourceFontName, fontFamily: 'serif', fontStyle: 'italic', fontWeight: 400 },
        { type: 'text', text: ' strong', fontScale: 1, fontName: styles.bold.sourceFontName, fontFamily: 'serif', fontStyle: 'normal', fontWeight: 700 },
        { type: 'text', text: ' different', fontScale: 1, fontName: styles.other.sourceFontName, fontFamily: 'sans-serif', fontStyle: 'normal', fontWeight: 400 },
        { type: 'text', text: ' slanted', fontScale: 1, fontName: styles.oblique.sourceFontName, fontFamily: 'sans-serif', fontStyle: 'oblique', fontWeight: 450 }
    ]);
    consistent(blocks);
    for (const field of ['sourceFontName', 'fontFamily', 'fontStyle', 'fontWeight']) {
        const changed = { ...styles.regular, [field]: styles.oblique[field] };
        const boundary = nativeBlocks({ items: [
            { ...item('Same', 100, 800, 10, 40, false), fontName: 'before' },
            { ...item('size', 141, 800, 10, 40), fontName: 'after' }
        ], styles: { before: styles.regular, after: changed } }, viewport);
        assert.deepEqual(boundary[0].runs.map(run => run.text), ['Same', ' size']);
    }
});

test('dehyphenation survives font changes inside a word and a separately styled hyphen', () => {
    const styles = {
        body: { sourceFontName: 'Book-Regular', fontFamily: 'serif', fontStyle: 'normal', fontWeight: 400 },
        italic: { sourceFontName: 'Book-Italic', fontFamily: 'serif', fontStyle: 'italic', fontWeight: 400 }
    };
    const blocks = nativeBlocks({ items: [
        item('Read reinforcement learning using rein', 100, 800, 10, 300, false),
        { ...item('-', 400, 800, 10, 5), fontName: 'italic' },
        { ...item('forcement concepts.', 100, 787, 10, 130), fontName: 'italic' },
        item('A source discretionary soft', 100, 700, 10, 300, false),
        { ...item('\u00ad', 400, 700, 10, 5), fontName: 'italic' },
        item('ware word.', 100, 687, 10, 130)
    ], styles }, viewport);
    assert.deepEqual(blocks.map(block => block.text), [
        'Read reinforcement learning using reinforcement concepts.',
        'A source discretionary software word.'
    ]);
    assert.deepEqual(blocks[0].runs.map(run => [run.text, run.fontStyle]), [
        ['Read reinforcement learning using rein', 'normal'], ['forcement concepts.', 'italic']
    ]);
    consistent(blocks);
});

test('optional native typography is validated without adding styling to legacy OCR runs', () => {
    const block = { type: 'text', text: 'Recognized prose', bbox: { x0: 1, y0: 1, x1: 100, y1: 20 },
        runs: [{ type: 'text', text: 'Recognized prose', fontScale: 1 }] };
    assert.equal(validBlocks([block], block.text), true);
    for (const [field, value] of [
        ['fontName', ''], ['fontName', 42], ['fontName', 'g_d7_f1'],
        ['fontFamily', '  '], ['fontFamily', false],
        ['fontStyle', 'bold'], ['fontWeight', '700'], ['fontWeight', 0],
        ['fontWeight', 1001], ['fontWeight', NaN], ['fontWeight', Infinity]
    ]) {
        const invalid = { ...block, runs: [{ ...block.runs[0], [field]: value }] };
        assert.equal(validBlocks([invalid], invalid.text), false, `${field}: ${value}`);
    }
    const styled = { ...block, runs: [{ ...block.runs[0], fontName: 'ABCDEF+Book',
        fontFamily: 'serif', fontStyle: 'oblique', fontWeight: 450 }] };
    assert.equal(validBlocks([styled], styled.text), true);
});

test('unstructured or internally inconsistent cached layouts are rejected', () => {
    assert.equal(validBlocks(undefined, 'Old cache'), false);
    const blocks = nativeBlocks({ items: [item('Here is ordinary body text', 100, 800, 10, 180)] }, viewport);
    blocks[0].runs[0].text = 'Different text';
    assert.equal(validBlocks(blocks, blocksText(blocks)), false);
});

test('mixed cached layouts exclude equations and figures from speech text and reject unsafe images or obsolete math images', () => {
    const bbox = { x0: 10, y0: 20, x1: 110, y1: 50 };
    const blocks = [
        { type: 'text', bbox, text: 'Before  after', runs: [
            { type: 'text', text: 'Before ', fontScale: 1 },
            { type: 'math', latex: 'Q_t(a)', display: false, fontScale: 1 },
            { type: 'text', text: ' after', fontScale: 1 }
        ] },
        { type: 'math', latex: '\\sum_i R_i', display: true, bbox, label: '(2.1)' },
        { type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_1/page-3-v15-native-region-1.png',
            width: 100, height: 30, bbox, alt: 'Figure 2.1' }
    ];
    assert.equal(blocksText(blocks), 'Before  after');
    assert.equal(validBlocks(blocks, 'Before  after'), true);
    for (const imageUrl of ['/uploads/pdf/book_1/../secret.png', 'https://example.org/image.png',
        '/uploads/pdf/book_1/page-3.jpg', '/uploads/pdf/book_1/page-3-v11-region-1.png',
        '/uploads/pdf/book_1/page-3-v15-native-region-0.png',
        '/uploads/pdf/book_1/page-3-region-1.png']) {
        assert.equal(validBlocks([...blocks.slice(0, 2), { ...blocks[2], imageUrl }], blocksText(blocks)), false);
    }
    assert.equal(validBlocks([...blocks.slice(0, 2), { ...blocks[2], kind: 'equation' }], blocksText(blocks)), false);
    assert.equal(validBlocks([{ ...blocks[1], latex: '' }], ''), false);
    assert.equal(validBlocks([{ ...blocks[2], width: 0 }], ''), false);
    assert.equal(validBlocks([{ ...blocks[0], type: undefined }], blocks[0].text), false);
});

test('an index drawn below its row and a stray row of commas join that row at their places', () => {
    // A text layer's subscript j read as a line of its own, and commas left under a row of italic letters.
    const host = 'a process P stores its message for process P in its mailbox;';
    const at = 100 + (host.indexOf('P in') + 1) * 5;
    // Rows as wide as the first one (300): "s" ends at x 250, "a" at 273.
    const commas = 'columns for s a and r here';
    const blocks = nativeBlocks({ items: [
        item(host, 100, 800, 10, host.length * 5),
        item('j', at, 797, 7, 3),
        item(commas, 100, 788, 10, 300),
        item(', ,', 249, 785, 10, 29.4),
        item('and the paragraph goes on with its last row here.', 100, 776, 10, 200)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => block.text), [
        'a process P stores its message for process Pj in its mailbox; columns for s, a, and r here and the paragraph goes on with its last row here.'
    ]);
    assert.deepEqual(blocks[0].runs.filter(run => run.script).map(run => [run.text, run.script]), [['j', 'sub']]);
    consistent(blocks);
});

test('a text layer\'s blocks decide its paragraphs; a formula read as text keeps its rows and takes its number', () => {
    const first = { key: 1, role: 'P' }, second = { key: 2, role: 'P' }, formula = { key: 3, role: 'Formula' }, number = { key: 4, role: 'P' };
    const row = (text, x, y, block, width = 300) => ({ ...item(text, x, y, 10, width), block });
    const rows = [
        row('The first paragraph of the page has two rows which', 100, 800, first),
        row('end here with a row as long as the one above it.', 100, 787, first),
        row('The second paragraph starts flush at the same edge', 100, 774, second),
        row('and the layout model knows that it is another one.', 100, 761, second),
        row('x = a + b', 180, 730, formula, 45),
        row('(1.1)', 380, 730, number, 25),
        row('n = 1', 190, 716, formula, 25)
    ];
    const blocks = nativeBlocks({ items: rows }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.kind, block.label]), [
        ['The first paragraph of the page has two rows which end here with a row as long as the one above it.', undefined, undefined],
        ['The second paragraph starts flush at the same edge and the layout model knows that it is another one.', undefined, undefined],
        ['x = a + b\nn = 1', 'formula', '(1.1)']
    ]);
    assert.equal(validBlocks(blocks, blocksText(blocks)), true);
    // Without the text layer's blocks the same rows are one paragraph by their geometry.
    const plain = nativeBlocks({ items: rows.slice(0, 4).map(({ block, ...rest }) => rest) }, viewport);
    assert.equal(plain.length, 1);
});

test('a code listing keeps its rows and their indentation', () => {
    const styles = { mono: { sourceFontName: 'LiberationMono', fontFamily: '"Liberation Mono", monospace' } };
    const code = (text, x, y) => ({ ...item(text, x, y, 10, text.length * 6), fontName: 'mono' });
    const blocks = nativeBlocks({ items: [code('int main() {', 100, 800), code('return 0;', 124, 788), code('}', 100, 776)], styles }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.preserveWhitespace]), [['int main() {\n    return 0;\n}', true]]);
    assert.equal(validBlocks(blocks, blocksText(blocks)), true);
});

test('a title and one-row paragraphs a line apart stay apart; a CJK face named monospace is no code; CJK rows run on', () => {
    // A browser's print: rows 28.5 apart (line height plus a paragraph margin), in a CJK face PDF.js calls monospace.
    const styles = { cjk: { sourceFontName: 'NotoSansCJKjp-Regular', fontFamily: 'monospace' } };
    const cjk = (text, x, y, size, width) => ({ ...item(text, x, y, size, width), fontName: 'cjk' });
    const blocks = nativeBlocks({ items: [
        cjk('逆さまのページ', 40, 838, 13, 91),
        cjk('このページは上下逆さまです。', 40, 808, 10.5, 147),
        item('This page was scanned upside down.', 40, 779.5, 10.5, 180),
        cjk('数字も読めるか確かめます：2026年10月25日、12345。', 40, 751, 10.5, 265),
        cjk('日本は南北に長い国です。冬は日本海側で雪が多く、太平洋側では晴れ', 40, 700, 10.5, 336),
        cjk('の日が続きます。', 40, 682, 10.5, 84)
    ], styles }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.preserveWhitespace]), [
        ['逆さまのページ', undefined], ['このページは上下逆さまです。', undefined], ['This page was scanned upside down.', undefined],
        ['数字も読めるか確かめます：2026年10月25日、12345。', undefined], ['日本は南北に長い国です。冬は日本海側で雪が多く、太平洋側では晴れの日が続きます。', undefined]
    ]);
});

test('native illustrations split paragraphs, retain column order and do not repeat source labels', () => {
    const figure = { type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_1/page-1-v15-native-region-1.png',
        width: 100, height: 20, bbox: { x0: 20, y0: 115, x1: 120, y1: 135 }, alt: 'Source chart' };
    const blocks = nativeBlocks({ items: [
        item('Left column before', 20, 800, 10, 100),
        item('Chart label', 25, 775, 7, 40),
        item('Left column after', 20, 750, 10, 100),
        item('Right column before', 200, 800, 10, 100),
        item('Right column after', 200, 787, 10, 100)
    ] }, viewport, [], [figure]);
    assert.deepEqual(blocks.map(block => block.type === 'image' ? block.alt : block.text),
        ['Left column before', 'Source chart', 'Left column after', 'Right column before Right column after']);
    assert.equal(blocksText(blocks), 'Left column before\n\nLeft column after\n\nRight column before Right column after');
    assert.equal(validBlocks(blocks, blocksText(blocks)), true);
    assert.equal(blocks[2].runs[0].fontScale, 1);
    assert.deepEqual(nativeBlocks({ items: [] }, viewport, [], [figure]), [figure]);
});

test('a folio or running head drawn out of place reads where it stands, and a picture follows the text above it', () => {
    // As Word writes a page: its footer first, then the body; the picture stands between the notes and its caption.
    const figure = { type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_1/page-4-v15-native-region-1.png',
        width: 300, height: 400, bbox: { x0: 20, y0: 160, x1: 320, y1: 560 }, alt: 'Organisation chart' };
    const body = [
        item('1. Introduction', 20, 820, 12, 90),
        item('Notes about this section:', 20, 795, 10, 130),
        item('Introduction text below is a copy of the earlier section.', 20, 780, 10, 300),
        item('Fig. 1.1. Staff at the office', 100, 325, 8, 120)
    ];
    const folio = item('Page 4 / 16', 160, 40, 8, 40);
    const read = items => nativeBlocks({ items }, viewport, [], [figure]).map(block => block.type === 'image' ? block.alt : block.text);
    const expected = ['1. Introduction', 'Notes about this section:', 'Introduction text below is a copy of the earlier section.',
        'Organisation chart', 'Fig. 1.1. Staff at the office', 'Page 4 / 16'];
    assert.deepEqual(read([folio, ...body]), expected);
    assert.deepEqual(read([...body, folio]), expected);
    // A running head drawn after the body reads first.
    assert.deepEqual(read([...body, folio, item('Agate RSD', 20, 870, 8, 50)]), ['Agate RSD', ...expected]);
    // A column's last row close to the body is no margin: the next column still follows it.
    assert.deepEqual(nativeBlocks({ items: [
        item('Left column first', 20, 800, 10, 100),
        item('Left column next', 20, 787, 10, 100),
        item('Left column last', 20, 774, 10, 100),
        item('Right column first', 200, 800, 10, 100),
        item('Right column next', 200, 787, 10, 100)
    ] }, viewport).map(block => block.text), ['Left column first Left column next Left column last', 'Right column first Right column next']);
});

test('a section heading or a page number alone on the column\'s centre amid the body is centred; an indented row is not', () => {
    // A book page (From Demons to Dracula p.20, user report 2026-11-14): body, a centred section heading, body, its folio.
    const blocks = nativeBlocks({ items: [
        item('of youth, and in Rome and Greece assumed the form of beautiful young women', 100, 860, 10, 400),
        item('who would ensnare unwary young men and attempt to devour them.', 100, 847, 10, 330),
        item('THE LAMIAE OF ROME AND GREECE', 210, 810, 10, 180),
        item('In the story of the philosopher Apollonius of Tyana, we hear that this', 100, 780, 10, 400),
        item('fine bride is one of the vampires, that is to say of those beings.', 100, 767, 10, 340),
        item('‘Yes,’ she said.', 115, 754, 10, 80),
        item('Among tales of vampiric beings, children are a common theme. In', 115, 741, 10, 385),
        item('various cultures, vampiric beings return from the dead to drink.', 100, 728, 10, 330),
        item('20', 295, 690, 10, 10)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => [block.text.slice(0, 20), block.align, block.indented]), [
        ['of youth, and in Rom', undefined, undefined], ['THE LAMIAE OF ROME A', 'center', undefined],
        ['In the story of the ', undefined, undefined], ['‘Yes,’ she said.', undefined, true],
        ['Among tales of vampi', undefined, true], ['20', 'center', undefined]
    ]);
    consistent(blocks);
});

test('a half title alone on its page is centred and its device keeps the blank rows above it; a section keeps its own', () => {
    // From Demons to Dracula p.3 (user report 2026-11-14): the title high on the page, the publisher's device at its foot.
    const device = { type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_1/page-3-v15-native-region-1.png',
        width: 40, height: 60, bbox: { x0: 280, y0: 700, x1: 320, y1: 760 }, alt: 'Device' };
    const page = nativeBlocks({ items: [item('From Demons to Dracula', 220, 800, 12, 160)] }, { ...viewport, width: 600 }, [], [device]);
    assert.deepEqual(page.map(block => [block.type, block.align, block.space]), [['text', 'center', undefined], ['image', undefined, 31]]);
    consistent(page);
    // A book's paragraphs follow one another; a section's heading has a blank row above it.
    const section = nativeBlocks({ items: [
        item('The first paragraph runs across the column of the page and on', 100, 800, 10, 400),
        item('to its end here.', 100, 787, 10, 100),
        item('The next paragraph begins indented and runs across the page', 115, 774, 10, 385),
        item('and ends.', 100, 761, 10, 60),
        item('A SECTION', 244, 735, 14, 112),
        item('The section begins here and runs across the column of the page', 100, 722, 10, 400),
        item('and ends.', 100, 709, 10, 60),
        item('Another paragraph begins indented and runs across the page', 115, 696, 10, 385),
        item('and ends.', 100, 683, 10, 60)
    ] }, viewport);
    assert.deepEqual(section.map(block => [block.text.slice(0, 13), block.align, block.space]), [
        ['The first par', undefined, undefined], ['The next para', undefined, undefined], ['A SECTION', 'center', 1],
        ['The section b', undefined, undefined], ['Another parag', undefined, undefined]
    ]);
    consistent(section);
});

test('rows beside a picture are its side text, shown beside it with their rows; a second column beside it is not', () => {
    // A plate (From Demons to Dracula p.21): its legend in the margin at the picture's left, the body below it.
    const figure = () => ({ type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_1/page-23-v15-native-region-1.png',
        width: 280, height: 400, bbox: { x0: 220, y0: 40, x1: 500, y1: 440 }, alt: 'The Lamia' });
    const legend = [
        item('Herbert Draper,', 100, 850, 10, 75),
        item('The Lamia, 1909,', 100, 837, 10, 70),
        item('oil on canvas.', 100, 824, 10, 60)
    ];
    const body = [
        item('with blood as a life-source within many differing cultures is prevalent', 100, 430, 10, 400),
        item('throughout history and its importance cannot be overstated here.', 100, 417, 10, 360)
    ];
    const plate = figure();
    const blocks = nativeBlocks({ items: [...legend, ...body] }, viewport, [], [plate]);
    assert.deepEqual(blocks.map(block => block.type === 'image' ? [block.alt, block.beside, block.side] : block.text), [
        ['The Lamia', 1, 'left'], 'Herbert Draper,\nThe Lamia, 1909,\noil on canvas.',
        'with blood as a life-source within many differing cultures is prevalent throughout history and its importance cannot be overstated here.'
    ]);
    consistent(blocks);
    // A page in two columns: the rows beside the picture run on above and below it as a column of their own.
    const twoColumns = nativeBlocks({ items: [
        item('Right column above the picture runs on down', 100, 880, 10, 110),
        ...legend,
        item('and goes on below the picture as well.', 100, 440, 10, 100)
    ] }, viewport, [], [figure()]);
    assert.equal(twoColumns.find(block => block.type === 'image').beside, undefined);
    consistent(twoColumns);
});

test('a centred verse is one paragraph a stanza with its rows, and an author\'s line alone on its centre is centred', () => {
    // A chapter opening: its title, a two-stanza epigraph, an author's name set alone well below it, then the body.
    const centred = (text, y, width, size = 10) => item(text, 300 - width / 2, y, size, width);
    const blocks = nativeBlocks({ items: [
        centred('The Ancient World', 860, 200, 20),
        centred('I have dug up the sky, I have hacked up the horizon,', 800, 300),
        centred('I have traversed the earth to its furthest extent,', 787, 240),
        centred('for I am a god, lord of the Netherworld.', 774, 160),
        centred('Torn from the Heavens, they fall from the sky,', 740, 260),
        centred('They hide in shadows, keepers of the night', 727, 200),
        centred('Matthew Beresford', 640, 110),
        item('Evidence of vampires, or beings with vampiric qualities, can be', 100, 560, 10, 400),
        item('traced back as far as ancient Egypt, Greece and Rome.', 100, 547, 10, 330)
    ] }, viewport);
    assert.deepEqual(blocks.map(block => [block.text, block.align]), [
        ['The Ancient World', 'center'],
        ['I have dug up the sky, I have hacked up the horizon,\nI have traversed the earth to its furthest extent,\n' +
            'for I am a god, lord of the Netherworld.', 'center'],
        ['Torn from the Heavens, they fall from the sky,\nThey hide in shadows, keepers of the night', 'center'],
        ['Matthew Beresford', 'center'],
        ['Evidence of vampires, or beings with vampiric qualities, can be traced back as far as ancient Egypt, Greece and Rome.', undefined]
    ]);
    consistent(blocks);
});

test('borderless and horizontal-only Table regions infer unruled cell grids while scattered/angled map labels stay rows', async () => {
    const { tableGrids } = await import('../reader-core/pdf-graphics.mjs');
    const W = 700, H = 500;
    const white = () => new Uint8ClampedArray(W * H * 4).fill(255);
    const drawH = (data, y, x0, x1) => {
        for (let x = x0; x <= x1; x++) {
            const o = (y * W + x) * 4;
            data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
        }
    };
    const drawV = (data, x, y0, y1) => {
        for (let y = y0; y <= y1; y++) {
            const o = (y * W + x) * 4;
            data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
        }
    };
    const w = (text, x0, y0, x1, y1, extra = {}) => ({
        text, size: 14, bbox: { x0, y0, x1, y1 }, region: 0, ...extra
    });

    // 1. Borderless single-line vocabulary grid (3 columns x 4 rows): unimodal row spacing -> 1 row per visual line.
    const vocabWords = [
        w('あさ', 60, 40, 95, 55), w('朝', 160, 40, 175, 55), w('morning', 240, 40, 300, 55),
        w('あした', 60, 70, 105, 85), w('明日', 160, 70, 190, 85), w('tomorrow', 240, 70, 310, 85),
        w('いつ', 60, 100, 95, 115), w('when', 240, 100, 280, 115),
        w('きょう', 60, 130, 105, 145), w('今日', 160, 130, 190, 145), w('today', 240, 130, 285, 145)
    ];
    const vocabTables = tableGrids(white(), W, H, 1, [{ role: 'Table', bbox: { x0: 50, y0: 30, x1: 350, y1: 160 } }], vocabWords);
    assert.equal(vocabTables.length, 1);
    assert.equal(vocabTables[0].xs.length, 4);
    assert.equal(vocabTables[0].ys.length, 5);
    assert.equal(vocabTables[0].cells.length, 12);
    assert.ok(vocabTables[0].cells.every(c => c.ruled === false));

    // 2. Multi-line wrapped borderless/horizontal-only table with stray slicing vertical marks:
    //    rejects the bogus narrow strip and groups bimodal wrapped cell lines into one <tr> per table row.
    const rsdWords = [
        w('Term', 60, 40, 95, 54), w('Description', 180, 40, 260, 54),
        w('Admin Staff', 60, 70, 135, 84), w('Staff within Agate whose role is to provide', 180, 70, 460, 84),
        w('administrative support for campaigns.', 180, 86, 410, 100),
        w('Advert', 60, 118, 105, 132), w('An advertisement designed by Agate as part', 180, 118, 455, 132),
        w('of a campaign for TV or print.', 180, 134, 370, 148)
    ];
    const rsdData = white();
    drawH(rsdData, 34, 55, 470);
    drawH(rsdData, 60, 55, 470);
    drawV(rsdData, 56, 34, 155);
    drawV(rsdData, 80, 34, 155); // stray mark slicing right through 'Term', 'Admin Staff', 'Advert'
    const rsdTables = tableGrids(rsdData, W, H, 1, [{ role: 'Table', bbox: { x0: 50, y0: 30, x1: 480, y1: 165 } }], rsdWords);
    assert.equal(rsdTables.length, 1);
    assert.equal(rsdTables[0].xs.length, 3); // 2 columns (Term | Description)
    assert.equal(rsdTables[0].ys.length, 4); // 3 rows (header + Admin Staff + Advert)
    assert.ok(rsdTables[0].cells.every(c => c.ruled === false));

    // 3. Map / diagram mislabeled Table (angled, vertical or scattered single-row labels) returns no table.
    const mapWords = [
        w('北海道 Hokkaido', 100, 50, 220, 66),
        w('東京', 260, 180, 285, 200, { angle: -28, corner: { x: 260, y: 180 }, length: 30 }),
        w('太', 470, 160, 480, 174, { vertical: true }),
        w('那覇 Naha', 250, 290, 320, 306)
    ];
    assert.deepEqual(tableGrids(white(), W, H, 1, [{ role: 'Table', bbox: { x0: 80, y0: 40, x1: 520, y1: 330 } }], mapWords), []);

    // Scattered horizontal-only labels with only 1 multi-item row are also rejected.
    const scatteredWords = [
        w('North', 100, 50, 140, 64),
        w('West', 80, 150, 115, 164), w('East', 420, 150, 455, 164),
        w('South', 260, 260, 305, 274)
    ];
    assert.deepEqual(tableGrids(white(), W, H, 1, [{ role: 'Table', bbox: { x0: 60, y0: 40, x1: 480, y1: 290 } }], scatteredWords), []);
});

test('makeTable keeps flush-left wide prose cells left-aligned while centering truly centered cells and copying as TSV', async () => {
    const { renderNativePdfBlocks } = await import('../reader-core/pdf-reader.js');
    const makeNode = (nodeType, tag = '') => {
        const node = {
            nodeType, tag, className: '', dataset: {}, style: {}, childNodes: [], listeners: {},
            classList: {
                add(...c) { node.className = `${node.className} ${c.join(' ')}`.trim(); },
                contains(c) { return node.className.split(/\s+/).includes(c); }
            },
            setAttribute(k, v) { node[k] = v; },
            append(...items) { for (const i of items) node.appendChild(typeof i === 'string' ? makeNode(3, i) : i); },
            appendChild(child) { child.parentElement = node; node.childNodes.push(child); return child; },
            before(...items) {
                const siblings = node.parentElement.childNodes;
                const idx = siblings.indexOf(node);
                const nodes = items.map(i => (typeof i === 'string' ? makeNode(3, i) : i));
                for (const n of nodes) n.parentElement = node.parentElement;
                siblings.splice(idx, 0, ...nodes);
            },
            replaceWith(next) {
                const i = node.parentElement.childNodes.indexOf(node);
                node.parentElement.childNodes[i] = next;
                next.parentElement = node.parentElement;
            },
            querySelectorAll(sel) {
                const out = [];
                const walk = (cur, prevEl) => {
                    let prev = null;
                    for (const child of cur.childNodes) {
                        if (child.nodeType !== 1) continue;
                        const match = sel === 'tr' ? child.tag === 'tr'
                            : sel === '.pdf-plain-table' ? child.classList.contains('pdf-plain-table')
                            : sel === 'td + td' ? child.tag === 'td' && prev?.tag === 'td'
                            : sel === '.pdf-plain-cell-line + .pdf-plain-cell-line'
                                ? child.classList.contains('pdf-plain-cell-line') && prev?.classList.contains('pdf-plain-cell-line')
                            : false;
                        if (match) out.push(child);
                        walk(child, child);
                        prev = child;
                    }
                };
                walk(node, null);
                return out;
            },
            addEventListener(type, fn) { node.listeners[type] = fn; },
            get textContent() { return nodeType === 3 ? tag : node.childNodes.map(c => c.textContent).join(''); },
            set textContent(v) { if (nodeType === 3) tag = v; else { node.childNodes = []; if (v) node.append(v); } }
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
    const word = (text, x0, y0, x1, y1, extra = {}) => ({
        text, size: 14, bbox: { x0, y0, x1, y1 }, region: 0, ...extra
    });
    const block = {
        type: 'text',
        kind: 'page',
        bbox: { x0: 0, y0: 0, x1: 600, y1: 400 },
        regions: [{ role: 'Table', bbox: { x0: 50, y0: 30, x1: 550, y1: 220 } }],
        tables: [{
            region: 0,
            xs: [50, 250, 450, 550],
            ys: [30, 80, 140],
            cells: [
                { r: 0, c: 0, rs: 1, cs: 1, ruled: false },
                { r: 0, c: 1, rs: 1, cs: 1, ruled: false },
                { r: 0, c: 2, rs: 1, cs: 1, ruled: false },
                { r: 1, c: 0, rs: 1, cs: 1, ruled: false },
                { r: 1, c: 1, rs: 1, cs: 1, ruled: false },
                { r: 1, c: 2, rs: 1, cs: 1, ruled: false }
            ]
        }],
        words: [
            // Col 0: flush-left short + full-width multi-line prose (centered midpoint, must NOT center!)
            word('Term', 60, 45, 95, 60),
            word('1', 260, 45, 270, 60, { before: ' ' }),
            word('22', 492, 45, 508, 60, { before: ' ' }), // narrow centered in [450..550]
            word('Full width left aligned prose', 60, 95, 240, 110, { before: '\n' }),
            word('short', 60, 114, 100, 129, { before: '\n' }),
            word('second row', 260, 95, 340, 110, { before: ' ' }),
            word('1984', 485, 95, 515, 110, { before: ' ' })
        ],
        text: 'Term 1 22\nFull width left aligned prose\nshort second row 1984'
    };
    const root = renderNativePdfBlocks([block], doc, { plain: true });
    const plainPage = root.childNodes[0];
    const tableWrap = plainPage.childNodes.find(n => n.className === 'pdf-plain-table-wrap');
    assert.ok(tableWrap);
    const tds = [];
    const findTds = n => { for (const c of n.childNodes) { if (c.tag === 'td') tds.push(c); else if (c.nodeType === 1) findTds(c); } };
    findTds(tableWrap);
    assert.equal(tds.length, 6);
    assert.ok(tds.every(td => td.className === 'pdf-plain-cell-open' && td.style.verticalAlign === 'top'));
    // Col 0 row 1 ('Full width left aligned prose' / 'short') stays left-aligned, while Col 2 ('22', '1984') centers.
    assert.notEqual(tds[3].style.textAlign, 'center');
    assert.equal(tds[2].style.textAlign, 'center');
    assert.equal(tds[5].style.textAlign, 'center');
    // Copy emits tab-separated cells and newline-separated rows.
    currentFragment = tableWrap;
    let copied = '';
    plainPage.listeners.copy({ clipboardData: { setData: (_type, val) => { copied = val; } }, preventDefault() {} });
    assert.equal(copied, 'Term\t1\t22\nFull width left aligned prose short\tsecond row\t1984');
});

test('unnormalized synthesized CFF font runs scale by capHeight/xHeight before paragraph grouping', () => {
    // Synthesized CFF subsets (e.g. Adobe ClearScan) fill the 1000-unit em square unevenly and compensate in the
    // text matrix: italic runs at 26 px with capHeight 0.748 and a 12.25 px glyph with xHeight 1.025 match 19.5 px
    // body (capHeight 0.990, xHeight 0.638), while a 21.88 px block quote (capHeight 0.815, bogus xHeight 0.799)
    // is genuinely smaller than the body (~0.92).
    const run = (str, x, y, size, width, fontName, hasEOL = true) => ({ ...item(str, x, y, size, width, hasEOL), fontName });
    const blocks = nativeBlocks({
        items: [
            run('First line of prose continuing across the full column width and', 54, 800, 19.5, 678, 'body'),
            run('naming ', 54, 770, 19.5, 70, 'body', false),
            run('The End of History', 124, 770, 26.0, 200, 'italic', false),
            run(' and ', 324, 770, 19.5, 45, 'body', false),
            run('The National Inte', 369, 770, 26.0, 180, 'italic', false),
            run('r', 549, 770, 12.25, 10, 'glyph', false),
            run('est in print.', 559, 770, 26.0, 165, 'italic', true),
            run('Third line finishes the same paragraph without splitting on font changes.', 54, 740, 19.5, 660, 'body'),
            run('A smaller indented block quote whose subset lacked lowercase x', 106, 680, 21.88, 626, 'quote'),
            run('and therefore carries a bogus sxHeight close to its capHeight.', 106, 654, 21.88, 520, 'quote')
        ],
        styles: {
            body: { capHeight: 0.99, xHeight: 0.638, ascent: 1.006 },
            italic: { capHeight: 0.748, xHeight: 0.556, ascent: 0.838 },
            glyph: { xHeight: 1.025, ascent: 1.585 },
            quote: { capHeight: 0.815, xHeight: 0.799, ascent: 0.89 }
        }
    }, viewport);
    assert.equal(blocks.length, 2, 'mixed synthesized runs stay in one paragraph');
    const bodyScales = blocks[0].runs.map(r => r.fontScale);
    for (const s of bodyScales) assert.ok(s >= 0.98 && s <= 1.03, `inline synthesized run normalized near 1.0 (got ${s})`);
    const quoteScale = blocks[1].runs[0].fontScale;
    assert.ok(quoteScale > 0.88 && quoteScale < 0.95, `block quote scales smaller than body (got ${quoteScale})`);
    consistent(blocks);
});

test('sparse single-column figures keep top-to-bottom order, right-aligned blocks keep align=right, and tab-indented footnotes stay one paragraph', () => {
    // 1. Sparse title page: bottom-right publisher logo must stay after narrower centred blocks, not jump above them.
    const centred = (text, y, size, width) => item(text, 370 - width / 2, y, size, width);
    const fleuron = { type: 'image', kind: 'figure', bbox: { x0: 339, y0: 295, x1: 401, y1: 332 }, width: 62, height: 37, pageWidth: 789, imageUrl: '/uploads/pdf/book1/page-3-v15-native-region-1.png', alt: 'Ornament' };
    const logo = { type: 'image', kind: 'figure', bbox: { x0: 551, y0: 660, x1: 716, y1: 714 }, width: 165, height: 54, pageWidth: 789, imageUrl: '/uploads/pdf/book1/page-3-v15-native-region-2.png', alt: 'Publisher' };
    const titlePage = nativeBlocks({ items: [
        centred('History of the Idea', 695, 34, 540),
        centred('ROBERT NISBET', 528, 18, 300),
        centred('TRANSLATED BY', 390, 16, 180),
        centred('A. TRANSLATOR', 368, 16, 200)
    ] }, viewport, [], [fleuron, logo]);
    assert.deepEqual(titlePage.map(b => b.type === 'image' ? b.alt : b.text.split('\n')[0]),
        ['History of the Idea', 'Ornament', 'ROBERT NISBET', 'TRANSLATED BY', 'A. TRANSLATOR', 'Publisher']);
    consistent(titlePage);

    // 2. Right-aligned attribution / folio block, standalone horizontal rule, and tab-indented numbered footnotes.
    const rule = { type: 'rule', bbox: { x0: 54, y0: 615, x1: 350, y1: 617 }, pageWidth: 789 };
    const prosePage = nativeBlocks({ items: [
        item('Body paragraph line one running across the full prose measure of this page', 54, 800, 14, 680),
        item('and continuing smoothly on the second line to establish the column edges.', 54, 778, 14, 670),
        item('20 years later the discussion resumed across the entire width of the column', 54, 730, 14, 680),
        item('New indented paragraph starting right after a full line with a leading number.', 86, 708, 14, 648),
        item('2', 54, 260, 12, 8, false),
        item('Translator note continuing past the full width of the footnote column:', 92, 260, 12, 640, true),
        item('Publisher Press, 2016.', 92, 242, 12, 180),
        item('3', 54, 224, 12, 8, false),
        item('Second footnote starts a separate paragraph immediately below.', 92, 224, 12, 420),
        item('13', 715, 160, 12, 19)
    ] }, viewport, [], [], [rule]);
    assert.equal(prosePage.find(b => b.type === 'rule')?.bbox.y0, 615);
    assert.ok(prosePage.some(b => b.text === '20 years later the discussion resumed across the entire width of the column'),
        'prose starting with a normal space after a number does not swallow the next indented paragraph');
    assert.ok(prosePage.some(b => b.text === '2 Translator note continuing past the full width of the footnote column: Publisher Press, 2016.'),
        'tab-indented footnote continuation stays merged in one paragraph');
    assert.ok(prosePage.some(b => b.text === '3 Second footnote starts a separate paragraph immediately below.'),
        'next numbered footnote begins a new block');
    const folio = prosePage.find(b => b.text === '13');
    assert.equal(folio?.align, 'right');
    consistent(prosePage);
});
