import { t } from '/frontend/src/i18n/index.js';

export function SettingsSidebar() {
    return (
        <div id="settings-sidebar" className="glass-panel sidebar" aria-hidden="true">
            <div className="sidebar-header">
                <h2>{t('settings.title')}</h2>
                <button type="button" id="settings-close" className="close-btn" aria-label={t('common.close')}>
                    <i className="fa-solid fa-xmark" aria-hidden="true" />
                </button>
            </div>

            <div className="settings-content">
                <div id="link-return-setting" hidden>
                    <button type="button" id="link-return-settings" className="link-return-button">
                        <i className="fa-solid fa-arrow-rotate-left" aria-hidden="true" />
                        <span>{t('reader.returnBeforeLink')}</span>
                    </button>
                </div>

                <div className="setting-group device-setting" id="device-setting">
                    <label>
                        <i className="fa-solid fa-display" aria-hidden="true" /> {t('settings.thisDevice')}{' '}
                        <span id="device-settings-label" />
                    </label>
                    <small id="device-settings-status" role="status">
                        {t('settings.deviceCookieNote')}
                    </small>
                </div>

                <div className="setting-group">
                    <label>{t('settings.themePresets')}</label>
                    <div className="theme-presets">
                        <button
                            type="button"
                            className="theme-btn"
                            data-theme="original"
                            title={t('settings.themeOriginal')}
                            style={{ background: 'linear-gradient(135deg, #a1c4fd, #c2e9fb)', color: '#333', borderColor: '#a1c4fd' }}
                        >
                            <i className="fa-solid fa-book" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            className="theme-btn"
                            data-theme="dark"
                            title={t('settings.themeDark')}
                            style={{ background: '#181818', color: '#cca922', borderColor: '#333' }}
                        />
                        <button
                            type="button"
                            className="theme-btn"
                            data-theme="light"
                            title={t('settings.themeLight')}
                            style={{ background: '#f4f4f4', color: '#333', borderColor: '#ddd' }}
                        />
                        <button
                            type="button"
                            className="theme-btn"
                            data-theme="sepia"
                            title={t('settings.themeSepia')}
                            style={{ background: '#f4ecd8', color: '#5b4636', borderColor: '#e4dcc8' }}
                        />
                        <button
                            type="button"
                            className="theme-btn"
                            data-theme="oled"
                            title={t('settings.themeOled')}
                            style={{ background: '#000', color: '#d1d1d1', borderColor: '#222' }}
                        />
                    </div>
                </div>

                <hr />

                <div className="setting-group">
                    <label>{t('settings.readingMode')}</label>
                    <div className="reading-mode-presets">
                        <button type="button" className="mode-btn active" data-mode="scroll" id="mode-scroll-btn">
                            <i className="fa-solid fa-arrows-up-down" aria-hidden="true" /> {t('settings.modeScroll')}
                        </button>
                        <button type="button" className="mode-btn" data-mode="paged" id="mode-paged-btn">
                            <i className="fa-solid fa-book-open" aria-hidden="true" /> {t('settings.modePaged')}
                        </button>
                    </div>
                </div>

                <div className="setting-group" id="pdf-format-setting">
                    <label>{t('settings.pdfFormat')}</label>
                    <div className="reading-mode-presets">
                        <button type="button" className="mode-btn active" data-pdf-format="placed" id="pdf-format-placed-btn">
                            <i className="fa-solid fa-file-lines" aria-hidden="true" /> {t('settings.pdfPlaced')}
                        </button>
                        <button type="button" className="mode-btn" data-pdf-format="plain" id="pdf-format-plain-btn">
                            <i className="fa-solid fa-align-left" aria-hidden="true" /> {t('settings.pdfPlain')}
                        </button>
                    </div>
                </div>

                <div className="setting-group" id="text-align-setting">
                    <label>{t('settings.textAlign')}</label>
                    <div className="reading-mode-presets">
                        <button
                            type="button"
                            className="mode-btn active"
                            data-text-align="source"
                            title={t('settings.alignSourceTitle')}
                            aria-label={t('settings.alignSourceAria')}
                        >
                            {t('settings.alignSource')}
                        </button>
                        <button
                            type="button"
                            className="mode-btn"
                            data-text-align="left"
                            title={t('settings.alignLeft')}
                            aria-label={t('settings.alignLeftAria')}
                        >
                            <i className="fa-solid fa-align-left" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            className="mode-btn"
                            data-text-align="justify"
                            title={t('settings.alignJustify')}
                            aria-label={t('settings.alignJustifyAria')}
                        >
                            <i className="fa-solid fa-align-justify" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            className="mode-btn"
                            data-text-align="right"
                            title={t('settings.alignRight')}
                            aria-label={t('settings.alignRightAria')}
                        >
                            <i className="fa-solid fa-align-right" aria-hidden="true" />
                        </button>
                    </div>
                </div>

                <div className="setting-group" id="original-pdf-setting" hidden>
                    <label htmlFor="pdf-layout">{t('settings.pdfView')}</label>
                    <select id="pdf-layout" defaultValue="text-only">
                        <option value="text-only">{t('settings.pdfViewTextOnly')}</option>
                        <option value="text-right">{t('settings.pdfViewTextRight')}</option>
                        <option value="text-left">{t('settings.pdfViewTextLeft')}</option>
                        <option value="original-only">{t('settings.pdfViewOriginalOnly')}</option>
                    </select>
                    <small>{t('settings.pdfSplitterHint')}</small>
                    <a id="open-original-pdf" className="mode-btn" target="_blank" rel="noopener noreferrer">
                        <i className="fa-solid fa-arrow-up-right-from-square" aria-hidden="true" /> {t('settings.openOriginalPdf')}
                    </a>
                    <small>{t('settings.pdfOriginalNote')}</small>
                </div>

                <div className="setting-group" id="pdf-text-setting" hidden>
                    <label>{t('settings.pdfText')}</label>
                    <small id="pdf-text-description" role="status" />
                    <small id="pdf-text-current-status" className="pdf-text-status" role="status" />
                </div>

                <details id="text-layer-panel" className="text-layer-panel" hidden>
                    <summary>{t('settings.textLayerSummary')}</summary>
                    <p>{t('settings.textLayerIntro')}</p>
                    <form id="text-layer-form" className="text-layer-form">
                        <label htmlFor="text-layer-tier">
                            {t('settings.textLayerTier')}
                            <select id="text-layer-tier" defaultValue="mid">
                                <option value="low">{t('settings.tierLow')}</option>
                                <option value="mid">{t('settings.tierMid')}</option>
                                <option value="high">{t('settings.tierHigh')}</option>
                            </select>
                        </label>
                        <label htmlFor="text-layer-language">
                            {t('settings.textLayerLanguage')}
                            <select id="text-layer-language" aria-describedby="text-layer-language-hint" defaultValue="auto">
                                <option value="auto">{t('settings.autoDetect')}</option>
                            </select>
                        </label>
                        <small id="text-layer-language-hint">{t('settings.textLayerLanguageHint')}</small>
                        <label htmlFor="text-layer-place" id="text-layer-place-label" hidden>
                            {t('settings.textLayerPlace')}
                            <select id="text-layer-place" defaultValue="vps">
                                <option value="" disabled>{t('settings.placePick')}</option>
                                <option value="vps">{t('settings.placeVps')}</option>
                                <option value="compute">{t('settings.placeCompute')}</option>
                            </select>
                        </label>
                        <label htmlFor="text-layer-scope">
                            {t('settings.textLayerPages')}
                            <select id="text-layer-scope" defaultValue="current">
                                <option value="current">{t('settings.scopeCurrent')}</option>
                                <option value="range">{t('settings.scopeRange')}</option>
                                <option value="all">{t('settings.scopeAll')}</option>
                            </select>
                        </label>
                        <div id="text-layer-range" className="text-layer-range" hidden>
                            <label htmlFor="text-layer-from">
                                {t('settings.firstPage')}
                                <input id="text-layer-from" type="number" min="1" defaultValue="1" />
                            </label>
                            <label htmlFor="text-layer-to">
                                {t('settings.lastPage')}
                                <input id="text-layer-to" type="number" min="1" defaultValue="1" />
                            </label>
                        </div>
                        <button id="text-layer-submit" className="mode-btn" type="submit">
                            {t('settings.startTextLayer')}
                        </button>
                    </form>
                    <p id="text-layer-status" role="status" aria-live="polite" />
                    <ul id="text-layer-jobs" className="text-layer-jobs" />
                    <button id="text-layer-open" className="mode-btn" type="button" hidden>
                        {t('settings.openTextLayer')}
                    </button>
                    <button id="text-layer-clear" className="mode-btn danger-btn" type="button" hidden>
                        {t('settings.clearTextLayer')}
                    </button>
                </details>

                <hr />

                <div className="setting-group">
                    <label htmlFor="bg-color-picker">{t('settings.bgOuter')}</label>
                    <div className="color-picker-wrapper">
                        <input type="color" id="bg-color-picker" defaultValue="#181818" />
                    </div>
                </div>

                <div className="setting-group">
                    <label htmlFor="container-bg-picker">{t('settings.bgPage')}</label>
                    <div className="color-picker-wrapper">
                        <input type="color" id="container-bg-picker" defaultValue="#333333" />
                    </div>
                </div>

                <div className="setting-group">
                    <label htmlFor="text-color-picker">{t('settings.textColor')}</label>
                    <div className="color-picker-wrapper">
                        <input type="color" id="text-color-picker" defaultValue="#cca922" />
                    </div>
                </div>

                <hr />

                <div className="setting-group">
                    <label htmlFor="font-family-select">{t('settings.fontFamily')}</label>
                    <select id="font-family-select" defaultValue="original">
                        <option value="original">{t('settings.fontOriginal')}</option>
                        <option value="'Inter', sans-serif">{t('settings.fontInter')}</option>
                        <option value="'Outfit', sans-serif">{t('settings.fontOutfit')}</option>
                        <option value="'Lora', serif">{t('settings.fontLora')}</option>
                        <option value="system-ui, -apple-system, sans-serif">{t('settings.fontSystem')}</option>
                    </select>
                </div>

                <div className="setting-group">
                    <label htmlFor="font-size-slider">
                        {t('settings.fontSize')} <span id="font-size-val">24px</span>
                    </label>
                    <input type="range" id="font-size-slider" min="14" max="48" defaultValue="24" step="1" />
                </div>

                <div className="setting-group">
                    <label htmlFor="line-height-slider">
                        {t('settings.lineHeight')} <span id="line-height-val">2.0</span>
                    </label>
                    <input type="range" id="line-height-slider" min="1.0" max="3.0" defaultValue="2.0" step="0.1" />
                </div>

                <div className="setting-group">
                    <label htmlFor="max-width-slider">
                        {t('settings.pageWidth')} <span id="max-width-val">900px</span>
                    </label>
                    <input type="range" id="max-width-slider" min="500" max="1600" defaultValue="900" step="50" />
                </div>

                <div className="setting-group">
                    <label htmlFor="side-padding-slider">
                        {t('settings.sidePadding')} <span id="side-padding-val">80px</span>
                    </label>
                    <input type="range" id="side-padding-slider" min="0" max="200" defaultValue="80" step="10" />
                </div>

                <div className="setting-group">
                    <label htmlFor="paragraph-spacing-slider">
                        {t('settings.paragraphSpacing')} <span id="paragraph-spacing-val">1.5em</span>
                    </label>
                    <input type="range" id="paragraph-spacing-slider" min="0" max="5" defaultValue="1.5" step="0.1" />
                </div>

                <hr />

                <button
                    type="button"
                    id="save-default-settings-btn"
                    className="upload-btn"
                    style={{ width: '100%', marginTop: '10px', fontSize: '0.9rem', background: '#16a34a', borderColor: '#22c55e', color: 'white' }}
                >
                    <i className="fa-solid fa-floppy-disk" aria-hidden="true" /> <span>{t('settings.saveDefaults')}</span>
                </button>

                <button
                    type="button"
                    id="reset-settings-btn"
                    className="upload-btn"
                    style={{ width: '100%', marginTop: '10px', fontSize: '0.9rem', background: '#334155', borderColor: '#475569', color: '#f1f5f9' }}
                >
                    <i className="fa-solid fa-rotate-left" aria-hidden="true" /> <span>{t('settings.resetDefaults')}</span>
                </button>

                <button
                    type="button"
                    id="delete-book-btn"
                    className="upload-btn"
                    style={{ width: '100%', marginTop: '10px', fontSize: '0.9rem', background: '#dc2626', borderColor: '#ef4444', color: 'white' }}
                >
                    <i className="fa-solid fa-trash" aria-hidden="true" /> {t('settings.deleteBook')}
                </button>
            </div>
        </div>
    );
}
