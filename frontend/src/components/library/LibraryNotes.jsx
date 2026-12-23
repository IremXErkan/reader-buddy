import { t } from '/frontend/src/i18n/index.js';

export function LibraryNotes() {
    return (
        <main id="library-notes-view" aria-labelledby="library-notes-title" hidden>
            <header className="library-notes-heading">
                {/* Not an <h1>: Edge Read Aloud starts at the page's first one, hidden or not. */}
                <div id="library-notes-title" role="heading" aria-level="1" tabIndex={-1}>{t('notes.libraryTitle')}</div>
                <div className="library-notes-filters" id="library-notes-filters" hidden>
                    <label>
                        {t('notes.shelf')}
                        <select id="library-notes-shelf">
                            <option value="">{t('notes.allShelves')}</option>
                        </select>
                    </label>
                    <label>
                        {t('notes.book')}
                        <select id="library-notes-book">
                            <option value="">{t('notes.allBooks')}</option>
                        </select>
                    </label>
                </div>
            </header>
            <p id="library-notes-status" className="library-notes-message" role="status"
                data-loading={t('notes.loading')} data-empty={t('notes.empty')}
                data-no-match={t('notes.noMatch')} />
            <ul id="library-notes-list" className="library-notes-list"
                data-edit={t('notes.edit')} data-delete={t('notes.delete')} />
            <dialog id="library-note-dialog" className="modal-overlay" aria-labelledby="library-note-dialog-title">
                <form id="library-note-action-form" className="glass-panel modal-card book-notes-card">
                    <h2 id="library-note-dialog-title"
                        data-edit={t('notes.editTitle')} data-delete={t('notes.deleteTitle')} />
                    <blockquote id="library-note-action-quote" />
                    <label id="library-note-edit-field">
                        {t('notes.text')}
                        <textarea id="library-note-edit-text" maxLength={4000} rows={5} />
                    </label>
                    <p id="library-note-delete-confirm" hidden>{t('notes.deleteConfirm')}</p>
                    <p id="library-note-action-status" role="status" />
                    <div className="library-note-dialog-actions">
                        <button id="library-note-action-cancel" className="library-classify-button" type="button">
                            {t('common.cancel')}
                        </button>
                        <button id="library-note-action-submit" className="library-primary" type="submit"
                            data-edit={t('common.save')} data-delete={t('notes.deleteTitle')}
                            data-edited={t('notes.editSuccess')} data-deleted={t('notes.deleteSuccess')}
                            data-empty={t('notes.textRequired')}>
                            {t('common.save')}
                        </button>
                    </div>
                </form>
            </dialog>
        </main>
    );
}
