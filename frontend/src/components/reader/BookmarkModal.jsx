import { t } from '/frontend/src/i18n/index.js';
import { RichText } from '../layout/RichText.jsx';

export function BookmarkModal() {
    return (
        <dialog id="bookmark-modal" className="modal-overlay" aria-labelledby="bookmark-title">
            <div className="glass-panel modal-card bookmark-card">
                <div className="modal-header">
                    <div className="modal-title">
                        <i className="fa-solid fa-bookmark" aria-hidden="true" />
                        <h2 id="bookmark-title">{t('bookmark.title')}</h2>
                    </div>
                    <button
                        type="button"
                        id="bookmark-close"
                        className="close-btn"
                        title={t('common.close')}
                        aria-label={t('common.close')}
                    >
                        <i className="fa-solid fa-xmark" aria-hidden="true" />
                    </button>
                </div>
                <div className="modal-body">
                    <button type="button" id="bookmark-place" className="upload-btn bookmark-place-btn">
                        <i className="fa-solid fa-bookmark" aria-hidden="true" /> {t('bookmark.placeBtn')}
                    </button>
                    <p className="jump-note">{t('bookmark.placeHint')}</p>
                    <section id="bookmark-current" className="bookmark-entry" hidden>
                        <h3>{t('bookmark.currentHeading')}</h3>
                        <blockquote id="bookmark-excerpt" />
                        <p id="bookmark-meta" className="bookmark-meta" />
                        <div className="bookmark-actions">
                            <button type="button" id="bookmark-go" className="mode-btn">
                                <i className="fa-solid fa-location-arrow" aria-hidden="true" /> {t('bookmark.goToBookmark')}
                            </button>
                            <button type="button" id="bookmark-remove" className="mode-btn danger-btn">
                                <i className="fa-solid fa-trash-can" aria-hidden="true" /> {t('bookmark.remove')}
                            </button>
                        </div>
                    </section>
                    <section className="bookmark-entry">
                        <h3>{t('bookmark.savedHeading')}</h3>
                        <p id="bookmark-saved-meta" className="bookmark-meta" />
                        <button type="button" id="bookmark-saved-go" className="mode-btn" hidden>
                            <i className="fa-solid fa-location-arrow" aria-hidden="true" /> {t('bookmark.goToSaved')}
                        </button>
                    </section>
                    <p className="jump-hint">
                        {t('bookmark.footerHint')} <RichText id="bookmark.shortcut" parts={{ key: <strong>B</strong> }} />
                    </p>
                </div>
            </div>
        </dialog>
    );
}
