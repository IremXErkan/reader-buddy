import { t } from '/frontend/src/i18n/index.js';

export function PageJumpModal() {
    return (
        <dialog id="page-jump-modal" className="modal-overlay" aria-labelledby="page-jump-title">
            <div className="glass-panel modal-card">
                <div className="modal-header">
                    <div className="modal-title">
                        <i className="fa-solid fa-hashtag" aria-hidden="true" />
                        <h2 id="page-jump-title">{t('pageJump.title')}</h2>
                    </div>
                    <button
                        type="button"
                        id="page-jump-close"
                        className="close-btn"
                        title={t('common.close')}
                        aria-label={t('common.close')}
                    >
                        <i className="fa-solid fa-xmark" aria-hidden="true" />
                    </button>
                </div>
                <form id="page-jump-form">
                    <div className="modal-body">
                        <p className="jump-info">{t('pageJump.prompt')}</p>
                        <p className="jump-note" id="jump-page-note">{t('pageJump.epubNote')}</p>
                        <label className="jump-field-label" htmlFor="page-jump-input">
                            {t('pageJump.pageNumber')}
                        </label>
                        <div className="jump-input-row">
                            <input
                                type="number"
                                id="page-jump-input"
                                min="1"
                                max="1"
                                step="1"
                                defaultValue="1"
                                inputMode="numeric"
                                required
                                aria-describedby="page-jump-status jump-page-note"
                            />
                            <span className="jump-total-text">/ <span id="jump-total-pages">1</span></span>
                            <button type="submit" id="page-jump-submit" className="upload-btn jump-submit-btn">
                                {t('pageJump.go')}
                            </button>
                        </div>
                        <p id="page-jump-status" className="page-jump-status" aria-live="polite" role="status" />
                        <div className="jump-slider-row">
                            <label className="jump-field-label" htmlFor="page-jump-slider">
                                {t('pageJump.quickSlider')}
                            </label>
                            <input
                                type="range"
                                id="page-jump-slider"
                                min="1"
                                max="1"
                                defaultValue="1"
                                step="1"
                                aria-label={t('pageJump.quickSlider')}
                            />
                        </div>
                        <p className="jump-hint">{t('pageJump.shortcutHint')}</p>
                    </div>
                </form>
            </div>
        </dialog>
    );
}
