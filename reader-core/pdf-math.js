// Formulas of a reader text-layer PDF, the same in all three versions: drawn with KaTeX, copied as their LaTeX.

/** `renderMath(latex, display, fontScale)` for renderNativePdfBlocks, drawing with the page's KaTeX (`globalThis.katex`). */
import { live, t } from '../frontend/src/i18n/index.js';

export function createMathRenderer(targetDocument = globalThis.document, katex = globalThis.katex) {
    return (latex, display = false, fontScale = 1) => {
        const math = targetDocument.createElement('span');
        math.className = 'pdf-math';
        math.style.fontSize = fontScale + 'em';
        math.dataset.latex = latex;
        math.dataset.display = String(display);
        math.tabIndex = 0;
        math.setAttribute('role', 'button');
        live(math, 'aria-label', () => t('pdfView.copyMath', { latex }));
        live(math, 'title', () => t('pdfView.copyMathTitle'));
        try {
            // KaTeX has no double-struck digits: the indicator 𝟙 (\mathbb{1}, \mathbbm{1}) is drawn as two ones overlapped.
            const drawn = latex.replace(/\\mathbbm?\s*\{\s*1\s*\}/g, '\\mathrm{1\\mkern-6.5mu1}');
            math.innerHTML = katex.renderToString(drawn, { displayMode: display, output: 'htmlAndMathml', throwOnError: true, trust: false });
        } catch {
            // LaTeX KaTeX cannot draw (or no KaTeX) stays readable as its source.
            math.textContent = latex;
        }
        return math;
    };
}

/** Replace each `[data-latex]` element in `fragment` with `$…$` / `$$…$$`; return how many were replaced. */
export function replaceMathWithLatex(fragment, targetDocument = fragment.ownerDocument) {
    const formulas = fragment.querySelectorAll('[data-latex]');
    for (const formula of formulas) {
        const delimiter = formula.dataset.display === 'true' ? '$$' : '$';
        formula.replaceWith(targetDocument.createTextNode(delimiter + formula.dataset.latex + delimiter));
    }
    return formulas.length;
}

/** Plain text for a browser selection spanning formulas (raw LaTeX inside one formula, `$…$` / `$$…$$` among
 * text otherwise); returns null when the selection contains no `[data-latex]`. */
export function serializeMathSelection(selection, targetDocument) {
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const element = node => node?.nodeType === 1 ? node : node?.parentElement;
    const startMath = element(selection.anchorNode)?.closest?.('[data-latex]');
    const endMath = element(selection.focusNode)?.closest?.('[data-latex]');
    if (startMath && startMath === endMath) return startMath.dataset.latex;
    const fragment = selection.getRangeAt(0).cloneContents();
    if (!replaceMathWithLatex(fragment, targetDocument)) return null;
    for (const block of fragment.querySelectorAll('p, .pdf-equation')) block.append('\n\n');
    return fragment.textContent;
}

/** A formula in `content` copies its LaTeX when clicked (or Enter/Space); a selection over formulas copies them as
 * $…$ / $$…$$ among the text. `active()`: whether the open book is a PDF. */
export function installMathCopy(content, active = () => true) {
    const view = content.ownerDocument.defaultView;
    content.addEventListener('click', async event => {
        const math = event.target.closest('[data-latex]');
        if (!math) return;
        event.stopPropagation();
        try {
            await view.navigator.clipboard.writeText(math.dataset.latex);
            live(math, 'title', () => t('pdfView.mathCopied'));
        } catch (error) {
            view.alert(t('pdfView.mathCopyFailed', { error: error.message }));
        }
    });
    content.addEventListener('keydown', event => {
        const math = event.target.closest('[data-latex]');
        if (!math || !['Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        math.click();
    });
    content.addEventListener('copy', event => {
        if (!active()) return;
        const text = serializeMathSelection(view.getSelection(), content.ownerDocument);
        if (text === null) return;
        event.clipboardData.setData('text/plain', text);
        event.preventDefault();
    });
}
