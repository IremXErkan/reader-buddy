import { t } from '/frontend/src/i18n/index.js';
import { RichText } from '../layout/RichText.jsx';

export function ExtensionModal() {
    return (
        <dialog id="extension-modal" className="modal-overlay" aria-labelledby="extension-title">
            <div className="glass-panel modal-card extension-card">
                <div className="modal-header">
                    <div className="modal-title">
                        <i className="fa-solid fa-puzzle-piece" aria-hidden="true" />
                        <h2 id="extension-title">{t('extension.title')}</h2>
                    </div>
                    <button
                        type="button"
                        id="extension-close"
                        className="close-btn"
                        title={t('common.close')}
                        aria-label={t('common.close')}
                    >
                        <i className="fa-solid fa-xmark" aria-hidden="true" />
                    </button>
                </div>
                <div className="modal-body">
                    <p className="jump-note">{t('extension.intro')}</p>
                    <a
                        id="extension-download"
                        className="upload-btn extension-download"
                        href="/reader-extension.zip"
                        download="reader-extension.zip"
                    >
                        <i className="fa-solid fa-download" aria-hidden="true" /> {t('extension.download')}
                    </a>
                    <ol className="extension-steps">
                        <li>
                            <RichText id="extension.step1" parts={{
                                file: <strong>reader-extension.zip</strong>, extract: <em>{t('extension.extractAll')}</em>
                            }} />
                        </li>
                        <li><RichText id="extension.step2" parts={{ page: <code id="extension-page">chrome://extensions</code> }} /></li>
                        <li><RichText id="extension.step3" parts={{ mode: <strong>{t('extension.developerMode')}</strong> }} /></li>
                        <li>
                            <RichText id="extension.step4" parts={{
                                load: <strong>{t('extension.loadUnpacked')}</strong>, folder: <strong>reader-extension</strong>
                            }} />
                        </li>
                        <li><RichText id="extension.step5" parts={{ shortcut: <strong>Alt+P</strong> }} /></li>
                        <li>
                            <RichText id="extension.step6" parts={{
                                options: <em>{t('extension.options')}</em>, origin: <code id="extension-origin" />
                            }} />
                        </li>
                    </ol>
                    <p className="jump-hint">
                        <strong>{t('extension.updateLabel')}</strong> {t('extension.updateNote')}
                    </p>
                </div>
            </div>
        </dialog>
    );
}
