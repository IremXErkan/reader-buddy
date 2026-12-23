// Formulas: the layout model's formula regions, their glyphs taken out of the text lines, the app's
// formula reading (LaTeX), and a readable linear form of that LaTeX for the invisible text layer.
import { canvasModule, centerIn, cropPng, median, pageFrame, union } from './common.mjs';

const LAYOUT_SCALE = 2.4;   // ~173 dpi, as the app's OCR page renders (1489 px for an A4 width)

/** The page drawn as the layout model and the formula reader see it: as it stands (`rotation`), turned further by
 * `angle` degrees about its centre (pageFrame: a page scanned askew drawn level). `frame`: that frame at scale 1. */
export async function renderPage(page, scale = LAYOUT_SCALE, rotation = page.rotate, angle = 0) {
    const frame = pageFrame(page, rotation, angle);
    const canvas = canvasModule.createCanvas(Math.ceil(frame.width * scale), Math.ceil(frame.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    // (PDF.js applies `transform` after the viewport's own.)
    const turn = frame.turn && [...frame.turn.slice(0, 4), frame.turn[4] * scale, frame.turn[5] * scale];
    await page.render({ canvasContext: context, viewport: page.getViewport({ scale, rotation }), ...(turn ? { transform: turn } : {}) }).promise;
    return { canvas, scale, png: await canvas.encode('png'), frame };
}

export function releaseRender(render) {
    if (render?.canvas) {
        render.canvas.width = 0;
        render.canvas.height = 0;
        render.canvas = null;
    }
}

// Regions that hold no running text: formulas and pictures.
const CONTAINERS = label => !['display_formula', 'inline_formula', 'table', 'image', 'chart', 'seal'].includes(label);

/** Layout detections (px) -> regions in page points, in the layout model's reading order; its display and inline
 * formulas as it names them (document-ocr-worker.py LAYOUT_LABELS: a formula in a table cell is inline). */
export function classifyRegions(detections, scale) {
    const regions = detections.map((d, index) => ({ index, label: d.label, score: d.score, px: { x0: d.bbox[0], y0: d.bbox[1], x1: d.bbox[2], y1: d.bbox[3] },
        bbox: { x0: d.bbox[0] / scale, y0: d.bbox[1] / scale, x1: d.bbox[2] / scale, y1: d.bbox[3] / scale } }));
    return { regions, display: regions.filter(r => r.label === 'display_formula'), inline: regions.filter(r => r.label === 'inline_formula'),
        blocks: regions.filter(r => CONTAINERS(r.label)) };
}

/** Move the glyphs of display formulas out of the page's text lines; glyphs inside an inline formula region
 * stay in their lines and point to that formula (its LaTeX arrives with the formula reading).
 * Returns { display, inline }: the formulas that hold glyphs. */
export function separateFormulas(pageRecord, display, inline) {
    const displayFormulas = display.map((region, k) => ({ id: `p${pageRecord.page}-f${k}`, region, bbox: region.bbox, glyphs: [] }));
    const inlineFormulas = inline.map((region, k) => ({ key: `p${pageRecord.page}-i${k}`, region, bbox: region.bbox, glyphs: [], latex: null }));
    const kept = [];
    for (const line of pageRecord.lines) {
        const rest = [];
        for (const glyph of line.glyphs) {
            const home = displayFormulas.find(f => centerIn(glyph.bbox, f.bbox, 1));
            if (home) { home.glyphs.push(glyph); continue; }
            const within = inlineFormulas.find(f => centerIn(glyph.bbox, f.bbox, 0.5));
            if (within) { within.glyphs.push(glyph); glyph.formula = within; line.hasMath = true; }   // always read, never decoded
            rest.push(glyph);
        }
        if (!rest.length) continue;
        if (rest.length !== line.glyphs.length) {
            line.glyphs = rest;
            line.bbox = rest.reduce((u, g) => union(u, g.bbox), rest[0].bbox);
        }
        kept.push(line);
    }
    pageRecord.lines = kept;
    return { display: displayFormulas.filter(f => f.glyphs.length), inline: inlineFormulas.filter(f => f.glyphs.length) };
}

/** Display formulas read as text (low and mid levels: no LaTeX reader there): the glyphs of each display formula
 * region leave the lines they share with other text for lines of their own, marked with the formula
 * (`formulaText`), so each formula is read like any line (Tesseract) and written as a Formula element of its own.
 * Nothing is dropped. Returns the number of formulas that hold glyphs. */
export function separateFormulaLines(pageRecord, display) {
    const regions = display.map((region, k) => ({ id: `p${pageRecord.page}-f${k}`, bbox: region.bbox }));
    const used = new Set();
    const lines = [];
    for (const line of pageRecord.lines) {
        const pieces = new Map();   // formula id ('' for the rest) -> glyphs
        for (const glyph of line.glyphs) {
            const key = regions.find(f => centerIn(glyph.bbox, f.bbox, 1))?.id ?? '';
            if (!pieces.has(key)) pieces.set(key, []);
            pieces.get(key).push(glyph);
        }
        if (pieces.size === 1) {
            const [key] = pieces.keys();
            if (key) { line.formulaText = key; used.add(key); }
            lines.push(line);
            continue;
        }
        // Pieces of a split line keep its order along the row; each is a line with its own id and glyph ids.
        [...pieces].sort(([, a], [, b]) => a[0].bbox.x0 - b[0].bbox.x0).forEach(([key, glyphs], k) => {
            const id = k ? `${line.id}-${k}` : line.id;
            const heights = glyphs.map(g => g.bbox.y1 - g.bbox.y0);
            const typical = median(heights);
            const letters = glyphs.filter(g => g.bbox.y1 - g.bbox.y0 >= 0.6 * typical);
            const piece = { ...line, id, glyphs,
                bbox: glyphs.reduce((u, g) => union(u, g.bbox), glyphs[0].bbox),
                height: median(letters.map(g => g.bbox.y1 - g.bbox.y0)) || typical, baseline: median(letters.map(g => g.bbox.y1)) || line.baseline };
            glyphs.forEach((glyph, n) => { glyph.id = `${id}:${n}`; });
            if (key) { piece.formulaText = key; used.add(key); } else delete piece.formulaText;
            lines.push(piece);
        });
    }
    pageRecord.lines = lines;
    return used.size;
}

/** The formula's region of the page render, with the app's 3 px margin. */
export function cropRegion(render, region) {
    return cropPng(render.canvas, region.px.x0 - 3, region.px.y0 - 3, region.px.x1 + 3, region.px.y1 + 3);
}

/** Visual rows of a display formula: glyphs grouped by vertical extent (a fraction's numerator, bar and
 * denominator overlap the row's "=" and sum signs, so they stay one row). */
export function formulaRows(formula) {
    const glyphs = [...formula.glyphs].sort((a, b) => a.bbox.y0 - b.bbox.y0);
    const typical = median(glyphs.map(g => g.bbox.y1 - g.bbox.y0)) || 5;
    const bands = [];
    for (const g of glyphs) {
        const last = bands[bands.length - 1];
        if (last && g.bbox.y0 <= last.y1 + Math.max(0.6, 0.12 * typical)) { last.y1 = Math.max(last.y1, g.bbox.y1); last.glyphs.push(g); }
        else bands.push({ y0: g.bbox.y0, y1: g.bbox.y1, glyphs: [g] });
    }
    return bands.map(band => {
        const xs = band.glyphs.map(g => g.bbox);
        // The row's main baseline: the most common glyph bottom among letter-sized glyphs.
        const bottoms = band.glyphs.filter(g => g.bbox.y1 - g.bbox.y0 >= 0.6 * typical).map(g => g.bbox.y1);
        return { x0: Math.min(...xs.map(b => b.x0)), x1: Math.max(...xs.map(b => b.x1)), y0: band.y0, y1: band.y1,
            baseline: bottoms.length ? median(bottoms) : band.y1, size: Math.max(4, typical / 0.68), glyphs: band.glyphs };
    });
}

// ---------- LaTeX -> linear Unicode (for search, copying and reading aloud; the LaTeX itself is kept apart) ----------
export const SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ',
    iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ', sigma: 'σ',
    varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘', bullet: '•',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', doteq: '≐', equiv: '≡', sim: '∼', simeq: '≃',
    propto: '∝', ll: '≪', gg: '≫', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', cup: '∪', cap: '∩',
    forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨', infty: '∞', infin: '∞', partial: '∂', nabla: '∇', emptyset: '∅',
    leftarrow: '←', gets: '←', larr: '←', rightarrow: '→', to: '→', rarr: '→', Leftarrow: '⇐', Rightarrow: '⇒', leftrightarrow: '↔',
    Leftrightarrow: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓', longrightarrow: '⟶', longleftarrow: '⟵',
    ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', prime: '′', degree: '°', mid: ' | ', vert: '|', Vert: '‖',
    langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', lbrace: '{', rbrace: '}',
    sum: '∑', prod: '∏', int: '∫', oint: '∮', coprod: '∐', bigcup: '⋃', bigcap: '⋂',
    '{': '{', '}': '}', '%': '%', '&': '&', '#': '#', '_': '_', '$': '$', '|': '‖', ',': ' ', ';': ' ', ':': ' ', '!': '', ' ': ' ',
    quad: ' ', qquad: ' ', displaystyle: '', textstyle: '', scriptstyle: '', limits: '', nolimits: '', left: '', right: '',
    cal: '', rm: '', bf: '', it: '', sf: '', tt: '', S: 'S',
    big: '', Big: '', bigg: '', Bigg: '', bigl: '', bigr: '', Bigl: '', Bigr: '', biggl: '', biggr: '', Biggl: '', Biggr: '',
    backslash: '\\', lvert: '|', rvert: '|', lVert: '‖', rVert: '‖', top: '⊤', perp: '⊥', dagger: '†', ell: 'ℓ', hbar: 'ℏ'
};
const FUNCTIONS = new Set(['log', 'ln', 'exp', 'max', 'min', 'arg', 'argmax', 'argmin', 'sin', 'cos', 'tan', 'lim', 'sup', 'inf',
    'det', 'Pr', 'dim', 'ker', 'deg', 'gcd', 'sec', 'csc', 'cot', 'sinh', 'cosh', 'tanh', 'limsup', 'liminf']);
const BIG_OPERATORS = new Set(['∑', '∏', '∫', '∮', '∐', '⋃', '⋂']);
const TEXT_COMMANDS = /^(text|textrm|textit|textbf|textsf|texttt|mbox|mathrm|operatorname|mathit|mathbf|mathsf|mathtt|mathcal|mathbb|mathfrak|mathscr|boldsymbol|bm|emph)$/;
const ACCENTS = { hat: '̂', widehat: '̂', bar: '̄', overline: '̅', tilde: '̃', widetilde: '̃', vec: '⃗', dot: '̇', ddot: '̈', check: '̌', breve: '̆', acute: '́', grave: '̀', underline: '' };
const SUPERSCRIPT = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾' };

function tokenize(latex) {
    const tokens = [];
    for (let i = 0; i < latex.length;) {
        const ch = latex[i];
        if (ch === '\\') {
            if (latex[i + 1] === '\\') { tokens.push({ t: 'row' }); i += 2; continue; }
            const m = /^\\([A-Za-z]+)\*?|^\\(.)/.exec(latex.slice(i));
            const name = m[1] ?? m[2];
            i += m[0].length;
            if (m[1] && TEXT_COMMANDS.test(name) && /^\s*\{/.test(latex.slice(i))) {
                // Text-like arguments keep their words and spaces.
                i = latex.indexOf('{', i) + 1;
                let depth = 1, body = '';
                for (; i < latex.length && depth; i++) {
                    if (latex[i] === '{') depth++;
                    else if (latex[i] === '}') depth--;
                    if (depth) body += latex[i];
                }
                const inner = /^(text|textrm|textit|textbf|textsf|texttt|mbox|emph)$/.test(name) || body.includes('~')
                    ? body.replace(/~/g, ' ').replace(/\s+/g, ' ').trim() : linear(body);
                tokens.push({ t: 'text', v: inner.replace(/\\([{}%&#_$])/g, '$1') });
                continue;
            }
            tokens.push({ t: 'cmd', v: name });
            continue;
        }
        if (/[\s~]/.test(ch)) { i++; continue; }
        if ('{}^_&'.includes(ch)) { tokens.push({ t: ch }); i++; continue; }
        tokens.push({ t: 'char', v: ch === '-' ? '−' : ch === '*' ? '∗' : ch });
        i++;
    }
    return tokens;
}

/** Recursive descent over the tokens: returns rows (by \\) of cells (by &) of output pieces. */
function parse(tokens) {
    let p = 0;
    const atom = () => {
        const tok = tokens[p];
        if (!tok) return '';
        if (tok.t === '{') { p++; const inner = sequence('}'); p++; return inner.rows.map(r => r.join(' ')).join('; '); }
        if (tok.t === 'char' || tok.t === 'text') { p++; return tok.v; }
        if (tok.t === 'cmd') { p++; return command(tok.v); }
        p++;
        return '';
    };
    const command = name => {
        if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') { const a = atom(), b = atom(); return `${wrap(a)}/${wrap(b)}`; }
        if (name === 'binom') { const a = atom(), b = atom(); return `C(${a}, ${b})`; }
        if (name === 'sqrt') {
            let index = '';
            if (tokens[p]?.t === 'char' && tokens[p].v === '[') { p++; while (tokens[p] && !(tokens[p].t === 'char' && tokens[p].v === ']')) index += atom(); p++; }
            const body = atom();
            return `${index === '3' ? '∛' : index === '4' ? '∜' : index ? index + '√' : '√'}${wrap(body)}`;
        }
        if (name in ACCENTS) { const body = atom(); return ACCENTS[name] && Array.from(body).length === 1 ? body + ACCENTS[name] : body; }
        if (name === 'begin') {
            const env = atom();
            if (/^(array|tabular)$/.test(env) && tokens[p]?.t === '{') atom();   // column spec
            const inner = sequence('end');
            p++; atom();                                                       // \end{env}
            const rows = inner.rows.map(r => r.join(' ').trim()).filter(Boolean);
            if (/matrix/.test(env)) return `[${rows.join('; ')}]`;
            return { rows };
        }
        if (name === 'left' || name === 'right' || /^[Bb]igg?[lr]?$/.test(name)) {
            const next = tokens[p];
            if (next && (next.t === 'char' || next.t === 'cmd')) {
                p++;
                const delimiter = next.t === 'char' ? (next.v === '.' ? '' : next.v) : SYMBOLS[next.v] ?? next.v;
                // An opening sized delimiter starts a new term: "1/n (Rn + …)", "StepSize [Target − …]".
                return name === 'left' || /l$/.test(name) ? ` ${delimiter}` : delimiter;
            }
            return '';
        }
        if (name === 'underset' || name === 'overset' || name === 'stackrel') {
            const mark = atom(), base = atom();
            return `${base}${shield(`${name === 'underset' ? '_' : '^'}${wrap(mark)}`)} `;
        }
        if (FUNCTIONS.has(name)) return `${name} `;
        if (name === 'not') { const next = atom(); return next === '=' ? '≠' : next === '∈' ? '∉' : next + '̸'; }
        if (name in SYMBOLS) return SYMBOLS[name];
        return name;
    };
    const scripted = base => {
        let sub = null, sup = null;
        while (tokens[p] && (tokens[p].t === '_' || tokens[p].t === '^')) {
            const kind = tokens[p].t;
            p++;
            const value = atom();
            if (kind === '_') sub = value; else sup = value;
        }
        if (sub === null && sup === null) return base;
        if (typeof base === 'object') base = base.rows.join('; ');
        const operator = BIG_OPERATORS.has(base) || FUNCTIONS.has(base);
        let out = base;
        // Variables carry flat subscripts (R1, Rn−1, q∗); operators keep their limits readable (∑_(i=1)^n).
        // Scripts are shielded from operator spacing: "Rn−1" must not become "Rn − 1".
        if (sub !== null) out += shield(operator ? `_${wrap(sub)}` : sub);
        if (sup !== null) {
            const small = Array.from(sup).every(ch => SUPERSCRIPT[ch]);
            out += small && !operator ? Array.from(sup).map(ch => SUPERSCRIPT[ch]).join('') : sup === '′' || sup === "'" ? '′' : shield(`^${wrap(sup)}`);
        }
        return operator ? ` ${out} ` : out;
    };
    const sequence = until => {
        const rows = [[]];
        let cell = '';
        const flush = () => { rows[rows.length - 1].push(cell); cell = ''; };
        while (p < tokens.length) {
            const tok = tokens[p];
            if (until === '}' && tok.t === '}') break;
            if (until === 'end' && tok.t === 'cmd' && tok.v === 'end') break;
            if (tok.t === 'row') { p++; flush(); rows.push([]); continue; }
            if (tok.t === '&') { p++; flush(); continue; }
            if (tok.t === '}') { p++; continue; }
            const value = scripted(atom());
            if (typeof value === 'object') {
                // A nested environment (array/aligned/cases) contributes its rows.
                flush();
                const [first, ...more] = value.rows;
                rows[rows.length - 1].push(first ?? '');
                for (const row of more) rows.push([row]);
                continue;
            }
            cell += value;
        }
        flush();
        return { rows };
    };
    return sequence(null);
}
/** True when the first "(" closes at the very end: "(a+b)" yes, "(a)/(b)" no. */
const enclosed = t => {
    if (!t.startsWith('(') || !t.endsWith(')')) return false;
    let depth = 0;
    for (let i = 0; i < t.length; i++) {
        if (t[i] === '(') depth++;
        else if (t[i] === ')' && --depth === 0) return i === t.length - 1;
    }
    return false;
};
const wrap = text => {
    const t = text.trim();
    return Array.from(t).length <= 1 || /^[\p{L}\p{N}.-]+$/u.test(t) || enclosed(t) ? t : `(${t})`;
};
const SHIELDED = { '−': '', '+': '', '=': '' };
const shield = text => text.replace(/[−+=]/g, ch => SHIELDED[ch]).replace(/\s+/g, '');
const unshield = text => text.replace(//g, '−').replace(//g, '+').replace(//g, '=');
const tidy = text => unshield(text
    .replace(/\s*([=≐≈≤≥≠≡∼≃∝←→⇐⇒↔⇔↦∈∉⊂⊆⊃∪∩<>])\s*/g, ' $1 ')
    .replace(/([\p{L}\p{N})\]}′∗⋯…-])\s*([+−±∓×·])\s*(?=\S)/gu, '$1 $2 ')
    .replace(/\s+([,.;:)\]])/g, '$1').replace(/([([])\s+/g, '$1')
    .replace(/\s{2,}/g, ' ').trim());
function linear(latex) { return parse(tokenize(latex)).rows.map(r => tidy(r.join(' '))).filter(Boolean).join('; '); }

/** LaTeX -> rows of readable linear text ("Qn ≐ (R1 + R2 + ⋯ + Rn−1)/(n − 1)."). */
export function latexToLinear(latex) {
    try {
        const rows = parse(tokenize(latex)).rows.map(r => tidy(r.join(' '))).filter(Boolean);
        return rows.length ? rows : [latex];
    } catch {
        return [latex.replace(/\\/g, '')];
    }
}
