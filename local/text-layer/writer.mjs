// The invisible text layer on top of untouched source pages (pdf-lib), as a tagged PDF: paragraphs are P
// (or H) structure elements, formulas Formula elements whose /Alt holds the LaTeX the reader renders.
// Characters are written in the Liberation face of their word, else in DejaVu Sans (symbols); any other character
// (CJK and other scripts) in GlyphLessFont, Tesseract's outline-less font: its codes are the UTF-16 code units
// (Identity-H) and an identity ToUnicode map gives them back, as in Tesseract's own PDFs.
import fs from 'fs';
import path from 'path';
import { requirePackage, FONT_DIR, SYMBOL_FONT, apply, invert, transformBox } from './common.mjs';

const { PDFDocument, PDFName, PDFString, PDFHexString, PDFNumber, PDFNull, PDFRawStream, PDFArray, PDFDict, decodePDFRawStream,
    PDFOperator, PDFOperatorNames, TextRenderingMode, beginText, endText, setFontAndSize, setTextMatrix, setTextRenderingMode,
    setCharacterSqueeze, showText, pushGraphicsState, popGraphicsState, setFillingRgbColor, beginMarkedContent,
    endMarkedContent, setGraphicsState, degrees } = requirePackage('pdf-lib');
const fontkit = requirePackage('@pdf-lib/fontkit');

const FILES = { symbol: SYMBOL_FONT };
for (const family of ['Serif', 'Sans', 'Mono']) {
    for (const style of ['Regular', 'Bold', 'Italic', 'BoldItalic']) FILES[`${family.toLowerCase()}-${style.toLowerCase()}`] = path.join(FONT_DIR, `Liberation${family}-${style}.ttf`);
}
FILES.unicode = path.join(FONT_DIR, 'GlyphLessFont.ttf');
const fontBytes = new Map();
const readFont = id => { if (!fontBytes.has(id)) fontBytes.set(id, fs.readFileSync(FILES[id])); return fontBytes.get(id); };
const UNICODE_WIDTH = 500;   // GlyphLessFont's advance (per 1000 em) of every code unit; Tz fits each word to its extent

/** GlyphLessFont as a Type0 font that writes any text: one 2-byte code per UTF-16 code unit, all drawn by glyph 1. */
function embedUnicodeFont(context) {
    const program = readFont('unicode');
    const fontFile = context.register(context.flateStream(program, { Length1: program.length }));
    const descriptor = context.register(context.obj({ Type: 'FontDescriptor', FontName: 'GlyphLessFont', Flags: 5, FontBBox: [0, 0, UNICODE_WIDTH, 1000],
        ItalicAngle: 0, Ascent: 1000, Descent: -1, CapHeight: 1000, StemV: 80, FontFile2: fontFile }));
    const gids = new Uint8Array(2 * 65536);
    for (let k = 1; k < gids.length; k += 2) gids[k] = 1;
    const cidToGid = context.register(context.flateStream(gids));
    // Identity ToUnicode; each bfrange keeps the high byte, as the specification asks.
    const hex = n => n.toString(16).toUpperCase().padStart(2, '0');
    const ranges = Array.from({ length: 256 }, (_, high) => `<${hex(high)}00> <${hex(high)}FF> <${hex(high)}00>`);
    const blocks = [];
    for (let k = 0; k < ranges.length; k += 100) {
        const part = ranges.slice(k, k + 100);
        blocks.push(`${part.length} beginbfrange`, ...part, 'endbfrange');
    }
    const cmap = ['/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def', '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
        '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange', ...blocks, 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end'].join('\n');
    const toUnicode = context.register(context.flateStream(cmap));
    const cidFont = context.register(context.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'GlyphLessFont',
        CIDSystemInfo: context.obj({ Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }),
        FontDescriptor: descriptor, DW: UNICODE_WIDTH, CIDToGIDMap: cidToGid }));
    const ref = context.register(context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'GlyphLessFont', Encoding: 'Identity-H',
        DescendantFonts: [cidFont], ToUnicode: toUnicode }));
    const units = text => text.length;   // UTF-16 code units
    return {
        name: 'GlyphLessFont', ref,
        widthOfTextAtSize: (text, size) => units(text) * UNICODE_WIDTH / 1000 * size,
        encodeText: text => PDFHexString.of(Array.from({ length: text.length }, (_, k) => text.charCodeAt(k).toString(16).padStart(4, '0')).join(''))
    };
}

/** Highest existing `/MCID` on a page (content streams and nested Form XObjects), or -1 if none, so appended
 * ReaderTextLayer elements allocate unused MCIDs instead of colliding with source Word/LaTeX structure tags. */
function maxPageMcid(context, page) {
    let max = -1;
    const seen = new Set();
    const scanStream = stream => {
        if (!(stream instanceof PDFRawStream)) return;
        let bytes;
        try { bytes = decodePDFRawStream(stream).decode(); } catch { return; }
        const text = Buffer.from(bytes).toString('latin1');
        for (const match of text.matchAll(/\/MCID\s+(\d+)/g)) {
            const id = Number(match[1]);
            if (id > max && id < 100000) max = id;
        }
    };
    const scanResources = resources => {
        const xobjects = resources?.lookupMaybe?.(PDFName.of('XObject'), PDFDict);
        if (!xobjects) return;
        for (const [, value] of xobjects.entries()) {
            const obj = context.lookup(value);
            if (!obj || seen.has(obj)) continue;
            seen.add(obj);
            if (obj instanceof PDFRawStream && obj.dict?.get(PDFName.of('Subtype')) === PDFName.of('Form')) {
                scanStream(obj);
                scanResources(obj.dict.lookupMaybe(PDFName.of('Resources'), PDFDict));
            }
        }
    };
    const contents = page.node.Contents();
    if (contents instanceof PDFRawStream) scanStream(contents);
    else if (contents instanceof PDFArray) {
        for (let k = 0; k < contents.size(); k++) scanStream(context.lookup(contents.get(k)));
    }
    scanResources(page.node.Resources());
    return max;
}

/** Returns the new PDF bytes: each word and space spans exactly its source extent (Tz), in reading order.
 * `tier` is recorded in the document information (ReaderTextLayer). */
export async function writeTextLayer(bytes, plan, { debug = false, tier = '' } = {}) {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    pdf.registerFontkit(fontkit);
    const context = pdf.context;
    const fonts = {}, programs = {};
    const fontFor = async id => {
        if (!fonts[id] && id === 'unicode') fonts[id] = embedUnicodeFont(context);
        else if (!fonts[id]) {
            programs[id] = fontkit.create(readFont(id));
            fonts[id] = await pdf.embedFont(readFont(id), { subset: true });
        }
        return fonts[id];
    };
    const has = (id, ch) => programs[id].hasGlyphForCodePoint(ch.codePointAt(0));
    const stats = { items: 0, symbolFallback: 0, unicodeFallback: 0, artifacts: 0, formulas: 0, inlineFormulas: 0, paragraphs: 0 };
    const mode = debug ? TextRenderingMode.Fill : TextRenderingMode.Invisible;
    const marked = (tag, mcid) => PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of(tag), context.obj({ MCID: mcid })]);

    // Structure tree: StructTreeRoot -> Document -> P/H/Formula; MCIDs map back through the ParentTree.
    const rootRef = context.nextRef(), documentRef = context.nextRef();
    const documentKids = [], parentTree = [];
    const element = (role, parentRef, pageRef, extra = {}) => {
        const ref = context.nextRef();
        return { ref, role, kids: [], dict: { Type: 'StructElem', S: role, P: parentRef, Pg: pageRef, ...extra } };
    };
    const finishElement = e => context.assign(e.ref, context.obj({ ...e.dict, K: e.kids.length === 1 ? e.kids[0] : e.kids }));

    // The layout model's pictures of each page it read (PDF space), in the document information (ReaderPictures):
    // a page listed has those and no others; a page not listed (no layout model) leaves the reader to the backdrop.
    const pictures = {};
    for (const pagePlan of plan.pages) {
        if (!pagePlan.pictures) continue;
        const toPage = invert(pagePlan.viewportTransform);
        pictures[pagePlan.page] = pagePlan.pictures.map(box =>
            transformBox(toPage, box).map(v => Math.round(v * 100) / 100));
    }
    for (const [pageIndex, pagePlan] of plan.pages.entries()) {
        if (!pagePlan.lines.length) continue;
        const page = pdf.getPage(pagePlan.page - 1);
        // A page scanned sideways or upside down is shown turned upright (its lines were read in that frame).
        if (pagePlan.rotation !== undefined) page.setRotation(degrees(pagePlan.rotation));
        // A line read in another frame than the page's (a vertical CJK column read as a row) carries that frame.
        let toPdf = invert(pagePlan.viewportTransform);
        const keys = {};
        const keyFor = async id => { if (!keys[id]) { const font = await fontFor(id); keys[id] = page.node.newFontDictionary(font.name, font.ref); } return keys[id]; };
        const operators = [pushGraphicsState()];
        if (debug) operators.push(setGraphicsState(page.node.newExtGState('ReaderOverlay', context.obj({ Type: 'ExtGState', ca: 0.55 }))), setFillingRgbColor(0.85, 0.05, 0.05));
        const parents = Array(maxPageMcid(context, page) + 1).fill(PDFNull);   // MCID -> structure element ref
        const inlineElements = new Map();   // one Formula element per inline formula, even across lines (limits, stacked fractions)
        // One element per layout block, even when its lines are not consecutive in reading order (a formula's rows
        // around its number, two columns read row by row): it is finished once the page is written.
        const blockElements = new Map();
        let block = null;

        /** One item: its characters in the chosen face, those the face lacks in the symbol font, any other in
         * GlyphLessFont; fitted to x0..x1. */
        const showItem = async (item, baseline) => {
            await fontFor(item.face);
            await fontFor('symbol');
            // A right-to-left word is written whole in GlyphLessFont (no shaping, codes are its characters), its
            // characters in visual order as PDFs store RTL text; readers turn them back into reading order.
            const runs = item.rtl ? [{ id: 'unicode', text: item.text }] : [];
            if (item.rtl) stats.unicodeFallback += item.text.length;
            for (const ch of item.rtl ? [] : Array.from(item.text)) {
                const id = has(item.face, ch) ? item.face : has('symbol', ch) ? 'symbol' : 'unicode';
                if (id === 'symbol') stats.symbolFallback++;
                if (id === 'unicode') stats.unicodeFallback++;
                const last = runs[runs.length - 1];
                if (last && last.id === id) last.text += ch; else runs.push({ id, text: ch });
            }
            let natural = 0;
            for (const run of runs) natural += (await fontFor(run.id)).widthOfTextAtSize(run.text, item.size);
            const target = Math.max(0.05, item.x1 - item.x0);
            const squeeze = natural > 0 ? Math.min(1000, Math.max(5, 100 * target / natural)) : 100;
            const [x, y] = apply(toPdf, item.x0, baseline);
            // A piece of a word set where it stands (a character under furigana) is a marked span of its own: PDF readers
            // join text runs that meet into one item, and the reader would spread the word's characters evenly again.
            if (item.piece) operators.push(PDFOperator.of(PDFOperatorNames.BeginMarkedContent, [PDFName.of('Span')]));
            // The frame's x axis is the line's direction, its up (viewport -y) the letters' up: upright, turned or vertical.
            operators.push(setCharacterSqueeze(squeeze), setTextMatrix(toPdf[0], toPdf[1], -toPdf[2], -toPdf[3], x, y));
            for (const run of runs) {
                const font = await fontFor(run.id);
                operators.push(setFontAndSize(await keyFor(run.id), item.size), showText(font.encodeText(run.text)));
            }
            if (item.piece) operators.push(PDFOperator.of(PDFOperatorNames.EndMarkedContent));
            stats.items++;
        };
        const showItems = async (items, baseline) => {
            operators.push(beginText(), setTextRenderingMode(mode));
            for (const item of items) await showItem(item, item.baseline ?? baseline);
            operators.push(endText());
        };

        for (const line of pagePlan.lines) {
            toPdf = invert(line.viewportTransform ?? pagePlan.viewportTransform);
            if (line.artifact) {
                // (A reading is marked so too: the reader takes it for the word it stands against without guessing
                // from its text, which the recognizer may have misread: い as L.)
                operators.push(beginMarkedContent('Artifact'));
                // (Under or Over inside it: the side of the line it reads.)
                if (line.ruby) operators.push(beginMarkedContent('Ruby'), beginMarkedContent(line.rubyUnder ? 'Under' : 'Over'));
                await showItems(line.items, line.baseline);
                if (line.ruby) operators.push(endMarkedContent(), endMarkedContent());
                operators.push(endMarkedContent());
                stats.artifacts++;
                continue;
            }
            if (line.formula) {
                // A display formula: its readable linear rows, one Formula element carrying the LaTeX.
                block = null;
                // Its region (/BBox): the reader places the drawn formula there (its linear text only roughly fits it).
                const formula = element('Formula', documentRef, page.ref, { Alt: PDFHexString.fromText(line.formula.latex),
                    ...(line.bbox ? { A: context.obj({ O: 'Layout', BBox: transformBox(toPdf, line.bbox) }) } : {}) });
                documentKids.push(formula.ref);
                const mcid = parents.length;
                parents.push(formula.ref);
                formula.kids.push(mcid);
                operators.push(marked('Formula', mcid));
                await showItems(line.items, line.baseline);
                operators.push(endMarkedContent());
                finishElement(formula);
                stats.formulas++;
                continue;
            }
            const key = line.block ?? line.id;
            if (!block || block.key !== key) {
                block = blockElements.get(key);
                if (!block) {
                    // A figure's or table's text carries the region the reader shows as the source picture (/BBox), in the
                    // line's frame or in the one the region was found in (a line set at an angle in a picture).
                    const region = line.region && transformBox(line.regionTransform ? invert(line.regionTransform) : toPdf, line.region);
                    block = element(line.role || 'P', documentRef, page.ref, region ? { A: context.obj({ O: 'Layout', BBox: region }) } : {});
                    block.key = key;
                    blockElements.set(key, block);
                    documentKids.push(block.ref);
                    stats.paragraphs++;
                }
            }
            // Runs of items: plain text, an inline formula, or a listing's wrap marker (artifact).
            const segments = [];
            for (const item of line.items) {
                const kind = item.artifact ? 'artifact' : item.formula ? `f:${item.formula}` : 'text';
                const last = segments[segments.length - 1];
                if (last && last.kind === kind) last.items.push(item); else segments.push({ kind, items: [item] });
            }
            for (const segment of segments) {
                if (segment.kind === 'artifact') {
                    operators.push(beginMarkedContent('Artifact'));
                    await showItems(segment.items, line.baseline);
                    operators.push(endMarkedContent());
                    stats.artifacts++;
                    continue;
                }
                const mcid = parents.length;
                if (segment.kind === 'text') {
                    parents.push(block.ref);
                    block.kids.push(mcid);
                    operators.push(marked(block.role, mcid));
                } else {
                    const key = segment.kind.slice(2);
                    let formula = inlineElements.get(key);
                    if (!formula) {
                        formula = element('Formula', block.ref, page.ref, { Alt: PDFHexString.fromText(line.formulas?.[key] ?? '') });
                        inlineElements.set(key, formula);
                        block.kids.push(formula.ref);
                        stats.inlineFormulas++;
                    }
                    formula.kids.push(mcid);
                    parents.push(formula.ref);
                    operators.push(marked('Formula', mcid));
                }
                await showItems(segment.items, line.baseline);
                operators.push(endMarkedContent());
            }
        }
        for (const element of blockElements.values()) finishElement(element);
        for (const formula of inlineElements.values()) finishElement(formula);
        operators.push(popGraphicsState());
        // The source drawing is wrapped in q/Q so its final graphics state cannot move the text layer.
        page.node.wrapContentStreams(context.register(context.stream('q')), context.register(context.stream('Q')));
        page.pushOperators(...operators);
        page.node.set(PDFName.of('StructParents'), PDFNumber.of(pageIndex));
        page.node.set(PDFName.of('Tabs'), PDFName.of('S'));
        parentTree.push(PDFNumber.of(pageIndex), context.obj(parents));
    }
    context.assign(documentRef, context.obj({ Type: 'StructElem', S: 'Document', P: rootRef, K: documentKids }));
    context.assign(rootRef, context.obj({ Type: 'StructTreeRoot', K: documentRef, ParentTree: context.obj({ Nums: parentTree }),
        ParentTreeNextKey: plan.pages.length }));
    pdf.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
    pdf.catalog.set(PDFName.of('MarkInfo'), context.obj({ Marked: true }));
    const info = pdf.getInfoDict();
    info.set(PDFName.of('Producer'), PDFString.of('Reader text layer (pdf-lib)'));
    info.set(PDFName.of('ReaderTextLayer'), PDFString.of(debug ? 'debug overlay' : `invisible text from source glyphs${tier ? `; ${tier}` : ''}`));
    // (Numbers, brackets and quotes only: a literal string needs no escapes.)
    if (Object.keys(pictures).length) info.set(PDFName.of('ReaderPictures'), PDFString.of(JSON.stringify(pictures)));
    // Compact XRef and object streams pack page dicts, outlines and structure elements near EOF (~100x fewer Range loads on VPS).
    return { bytes: await pdf.save({ useObjectStreams: true }), stats };
}
