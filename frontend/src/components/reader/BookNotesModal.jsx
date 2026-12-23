import { t } from '/frontend/src/i18n/index.js';

export function BookNotesModal() {
    return (
        <dialog id="book-notes-modal" className="modal-overlay" aria-labelledby="book-notes-title">
            <div className="glass-panel modal-card book-notes-card">
                <div className="modal-header">
                    <div className="modal-title"><h2 id="book-notes-title">{t('notes.title')}</h2></div>
                    <button type="button" id="book-notes-close" className="close-btn" aria-label={t('common.close')}>
                        <i className="fa-solid fa-xmark" aria-hidden="true" />
                    </button>
                </div>
                <div className="modal-body">
                    <form id="book-note-form" hidden>
                        <blockquote id="book-note-quote" />
                        <label className="jump-field-label" htmlFor="book-note-text">{t('notes.text')}</label>
                        <textarea id="book-note-text" rows={4} maxLength={4000} required />
                        <button type="submit" className="library-primary">{t('common.save')}</button>
                    </form>
                    <p id="book-notes-status" role="status" />
                    <p id="book-notes-empty" className="book-notes-muted" hidden>{t('notes.empty')}</p>
                    <ul id="book-notes-list" />
                </div>
            </div>
        </dialog>
    );
}
