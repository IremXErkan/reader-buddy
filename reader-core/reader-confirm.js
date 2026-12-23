// A question in the site's own window, in place of the browser's.
import { t } from '../frontend/src/i18n/index.js';

let dialog, answer;

function build() {
    dialog = document.createElement('dialog');
    dialog.id = 'confirm-modal';
    dialog.className = 'modal-overlay';
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-labelledby', 'confirm-title');
    dialog.setAttribute('aria-describedby', 'confirm-text');
    dialog.innerHTML = `<div class="glass-panel modal-card">
        <h2 id="confirm-title"></h2>
        <p id="confirm-text"></p>
        <div class="confirm-actions">
            <button type="button" class="book-edit-secondary"></button>
            <button type="button" class="jump-submit-btn"></button>
        </div>
    </div>`;
    const [no, yes] = dialog.querySelectorAll('button');
    no.addEventListener('click', () => dialog.close());
    yes.addEventListener('click', () => dialog.close('yes'));
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => answer?.(dialog.returnValue === 'yes'));
    document.body.append(dialog);
}

/** Asks and gives back whether the reader agreed. `danger` marks what cannot be taken back. */
export function askConfirm({ title, text = '', action, danger = false }) {
    if (!dialog) build();
    if (dialog.open) return Promise.resolve(false);
    const [no, yes] = dialog.querySelectorAll('button');
    dialog.querySelector('h2').textContent = title;
    const words = dialog.querySelector('p');
    words.textContent = text;
    words.hidden = !text;
    no.textContent = t('common.cancel');
    yes.textContent = action;
    yes.classList.toggle('is-danger', danger);
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => { answer = resolve; });
}
