import { t } from '/frontend/src/i18n/index.js';
import { LIBRARY_BOOK_TYPES } from '/reader-core/book-metadata.js';

export function BookEditModal() {
    return (
        <dialog id="book-edit-modal" className="modal-overlay" aria-labelledby="book-edit-title">
            <div className="glass-panel modal-card">
                <div className="modal-header">
                    <div className="modal-title">
                        <i className="fa-solid fa-pen" aria-hidden="true" />
                        <h2 id="book-edit-title">{t('library.editTitle')}</h2>
                    </div>
                    <button
                        type="button"
                        id="book-edit-close"
                        className="close-btn"
                        title={t('common.close')}
                        aria-label={t('common.close')}
                    >
                        <i className="fa-solid fa-xmark" aria-hidden="true" />
                    </button>
                </div>
                <form id="book-edit-form">
                    <div className="modal-body">
                        <label className="jump-field-label" htmlFor="book-edit-name">
                            {t('library.bookNameLabel')}
                        </label>
                        <input
                            type="text"
                            id="book-edit-name"
                            maxLength={1000}
                            required
                            autoComplete="off"
                        />
                        <label className="jump-field-label book-edit-label" htmlFor="book-edit-type">
                            {t('library.typeLabel')}
                        </label>
                        <select id="book-edit-type" defaultValue="">
                            <option value="">{t('library.typeUnassigned')}</option>
                            {LIBRARY_BOOK_TYPES.map(type => <option key={type} value={type}>{t(`library.types.${type}`)}</option>)}
                        </select>
                        <label className="jump-field-label book-edit-label" htmlFor="book-edit-shelf">
                            {t('library.shelfLabel')}
                        </label>
                        <select id="book-edit-shelf" defaultValue="">
                            <option value="">{t('library.noShelf')}</option>
                        </select>
                        <label className="book-edit-label book-edit-to-read">
                            <input type="checkbox" id="book-edit-to-read" />
                            {t('library.addToRead')}
                        </label>
                        <span className="jump-field-label book-edit-label">{t('library.coverLabel')}</span>
                        <div className="book-edit-cover-row">
                            <img
                                id="book-edit-cover"
                                className="book-edit-cover"
                                alt={t('library.coverAlt')}
                                hidden
                            />
                            <div className="book-edit-cover-actions">
                                <label className="book-edit-secondary">
                                    <input type="file" id="book-edit-cover-file" accept="image/*" />
                                    <i className="fa-solid fa-image" aria-hidden="true" /> {t('library.chooseImage')}
                                </label>
                                <button type="button" id="book-edit-cover-remove" className="book-edit-secondary">
                                    <i className="fa-solid fa-trash-can" aria-hidden="true" /> {t('library.removeCover')}
                                </button>
                            </div>
                        </div>
                        <p id="book-edit-status" className="page-jump-status" aria-live="polite" role="status" />
                        <div className="book-edit-actions">
                            <button type="submit" className="jump-submit-btn">{t('common.save')}</button>
                        </div>
                    </div>
                </form>
            </div>
        </dialog>
    );
}
