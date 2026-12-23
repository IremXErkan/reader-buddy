import { t } from '/frontend/src/i18n/index.js';

export function WikiWorkspace() {
    return (
        <main id="wiki-view" hidden>
            <aside id="wiki-shelf">
                <button type="button" id="wiki-library">
                    <i className="fa-solid fa-circle-nodes" aria-hidden="true" /> {t('wiki.libraryMap')}
                </button>
                <h2>{t('wiki.myBooks')}</h2>
                <input
                    type="search"
                    id="wiki-filter"
                    placeholder={t('wiki.filterBooks')}
                    aria-label={t('wiki.filterBooksLabel')}
                />
                <div id="wiki-books" />
            </aside>

            <div className="wiki-body">
                <label id="wiki-mobile-label" htmlFor="wiki-mobile-book">
                    {t('wiki.selectBook')}
                    <select id="wiki-mobile-book" />
                </label>

                <section id="wiki-atlas" hidden aria-labelledby="wiki-atlas-title">
                    <header className="atlas-heading">
                        <div className="atlas-title-block">
                            <h2 id="wiki-atlas-title">{t('wiki.libraryMap')}</h2>
                            <p id="wiki-atlas-info" />
                        </div>
                        <button type="button" id="wiki-atlas-update-toggle" disabled
                            aria-expanded="false" aria-controls="wiki-atlas-update-panel">
                            <span>{t('wiki.buildMap')}</span>
                        </button>
                    </header>

                    <div id="wiki-atlas-update-panel" hidden>
                        <div className="atlas-models">
                            <label hidden>
                                <span>{t('wiki.aiAccount')}</span>
                                <select id="wiki-atlas-provider" />
                            </label>
                            <label hidden>
                                <span>{t('wiki.model')}</span>
                                <select id="wiki-atlas-model" />
                            </label>
                            <label>
                                <span>{t('wiki.language')}</span>
                                <select id="wiki-atlas-language" aria-label={t('wiki.language')} defaultValue="Türkçe">
                                    <option value="Türkçe">Türkçe</option>
                                    <option value="English">English</option>
                                    <option value="Deutsch">Deutsch</option>
                                    <option value="Français">Français</option>
                                    <option value="Español">Español</option>
                                    <option value="Italiano">Italiano</option>
                                    <option value="Português">Português</option>
                                    <option value="Русский">Русский</option>
                                    <option value="العربية">العربية</option>
                                </select>
                            </label>
                        </div>
                        <p id="wiki-atlas-locked" hidden>{t('wiki.settingsLocked')}</p>
                        <p id="wiki-atlas-change" hidden>{t('wiki.modelChanged')}</p>
                        <details id="wiki-atlas-settings">
                            <summary>{t('wiki.sourcesAndKinds')}</summary>
                            <div className="atlas-drawer-body">
                                <p>{t('wiki.sourcesIntro1')}</p>
                                <p>{t('wiki.sourcesIntro2')}</p>
                                <div className="atlas-context-mode-row">
                                    <label htmlFor="wiki-atlas-context-mode">
                                        <span>{t('wiki.contextMode')}</span>
                                        <select id="wiki-atlas-context-mode" aria-label={t('wiki.contextMode')} defaultValue="stateless">
                                            <option value="stateless">{t('wiki.contextStateless')}</option>
                                            <option value="auto-compact">{t('wiki.contextAutoCompact')}</option>
                                        </select>
                                    </label>
                                    <small className="atlas-context-mode-hint">{t('wiki.contextModeHint')}</small>
                                </div>
                                <p id="wiki-atlas-kind-info" role="status" />
                                <button type="button" id="wiki-atlas-classify" hidden>
                                    {t('wiki.classifyKinds')}
                                </button>
                                <label id="wiki-atlas-web-option" hidden>
                                    <input type="checkbox" id="wiki-atlas-web" defaultChecked />
                                    {t('wiki.classifyWeb')}
                                </label>
                                <div id="wiki-atlas-books" />
                            </div>
                        </details>
                        <div className="atlas-actions">
                            <button type="button" id="wiki-atlas-start" disabled>
                                {t('wiki.buildMap')}
                            </button>
                            <button type="button" id="wiki-atlas-connect" hidden>
                                {t('wiki.connectAi')}
                            </button>
                            <button type="button" id="wiki-atlas-rebuild" hidden>
                                {t('wiki.rebuildFromScratch')}
                            </button>
                            <button id="wiki-atlas-delete" type="button" hidden>
                                {t('wiki.deleteMap')}
                            </button>
                        </div>
                    </div>

                    <div id="wiki-atlas-running" hidden>
                        <progress id="wiki-atlas-progress" aria-label={t('wiki.reviewedBooks')} />
                        <a href="/calls" className="wiki-watch">{t('calls.watch')}</a>
                        <button type="button" id="wiki-atlas-stop">{t('wiki.stop')}</button>
                    </div>

                    <p id="wiki-atlas-status" role="status" />
                    <p id="wiki-atlas-empty" hidden />

                    <div id="wiki-atlas-snapshot-bar" className="atlas-snapshot-bar" hidden>
                        <span id="wiki-atlas-snapshot-info" role="status" />
                        <button type="button" id="wiki-atlas-snapshot-back">
                            {t('wiki.backToCurrentMap')}
                        </button>
                    </div>

                    <div id="wiki-atlas-spoiler-bar" className="series-spoiler-bar" hidden />
                </section>

                <p id="wiki-empty" hidden>{t('wiki.emptyHint')}</p>

                <header id="wiki-heading">
                    <div id="wiki-cover" aria-hidden="true" />
                    <div>
                        <h2 id="wiki-title" />
                        <p id="wiki-place" />
                    </div>
                    <div id="wiki-controls" className="wiki-controls" hidden>
                        <button type="button" id="wiki-change">{t('wiki.backToRecords')}</button>
                        <button type="button" id="wiki-redo">{t('wiki.regenerate')}</button>
                    </div>
                </header>

                <section id="wiki-saved" hidden aria-labelledby="wiki-saved-label">
                    <h3 id="wiki-saved-label">{t('wiki.savedWikis')}</h3>
                    <div id="wiki-versions" />
                </section>

                <form id="wiki-form">
                    <fieldset id="wiki-options">
                        <legend>{t('wiki.optionsLegend')}</legend>
                        <p id="wiki-page-hint" />
                        <div className="wiki-fields">
                            <label id="wiki-page-label">
                                {t('wiki.page')}
                                <input
                                    id="wiki-page"
                                    type="number"
                                    min="1"
                                    max="100000"
                                    inputMode="numeric"
                                    required
                                    aria-describedby="wiki-page-hint"
                                />
                            </label>
                            <div id="wiki-epub-position-label" className="wiki-epub-pos-field" hidden aria-describedby="wiki-page-hint">
                                <span>{t('wiki.epubPosition')}</span>
                                <output id="wiki-epub-position" className="wiki-epub-position" />
                            </div>
                            <label id="wiki-kind-label">
                                {t('wiki.kind')}
                                <select id="wiki-kind" aria-label={t('wiki.kindLabel')} defaultValue="auto">
                                    <option value="auto">{t('wiki.kindAuto')}</option>
                                    <option value="fiction">{t('wiki.kindFiction')}</option>
                                    <option value="nonfiction">{t('wiki.kindNonfiction')}</option>
                                </select>
                            </label>
                            <label id="wiki-language-label">
                                {t('wiki.language')}
                                <select id="wiki-language" aria-label={t('wiki.language')} defaultValue="Türkçe">
                                    <option value="Türkçe">Türkçe</option>
                                    <option value="English">English</option>
                                    <option value="Deutsch">Deutsch</option>
                                    <option value="Français">Français</option>
                                    <option value="Español">Español</option>
                                    <option value="Italiano">Italiano</option>
                                    <option value="Português">Português</option>
                                    <option value="Русский">Русский</option>
                                    <option value="العربية">العربية</option>
                                </select>
                            </label>
                        </div>
                        <div className="wiki-models">
                            <label id="wiki-provider-label">
                                {t('wiki.aiAccount')}
                                <select id="wiki-provider" aria-label={t('wiki.accountLabel')} />
                            </label>
                            <label hidden>
                                {t('wiki.model')}
                                <select id="wiki-model" aria-label={t('wiki.modelLabel')} />
                            </label>
                        </div>
                        <details id="wiki-advanced">
                            <summary>{t('wiki.advanced')}</summary>
                            <div>
                                <label id="wiki-context-mode-label">
                                    {t('wiki.contextMode')}
                                    <select id="wiki-context-mode" aria-label={t('wiki.contextMode')} defaultValue="stateless">
                                        <option value="stateless">{t('wiki.contextStateless')}</option>
                                        <option value="auto-compact">{t('wiki.contextAutoCompact')}</option>
                                    </select>
                                </label>
                                <small>{t('wiki.contextModeHint')}</small>
                            </div>
                        </details>
                        <button id="wiki-connect" type="button" hidden>{t('wiki.connectAccount')}</button>
                        <p id="wiki-sharing" />
                        <button id="wiki-create" type="submit">{t('wiki.openWiki')}</button>
                    </fieldset>
                </form>

                <div id="wiki-progress">
                    <span id="wiki-status" role="status" />
                    <button type="button" id="wiki-cancel" hidden>{t('common.cancel')}</button>
                </div>

                <section id="wiki-result" hidden aria-label={t('wiki.bookWiki')}>
                    <div id="wiki-filter-bar" className="wiki-filter-bar" hidden>
                        <div className="wiki-filter-inputs">
                            <div id="wiki-view-series" className="series-finished" hidden>
                                <span id="wiki-view-series-label">{t('wiki.finishedVolume')}</span>
                                <div id="wiki-view-series-strip" className="series-segments" role="group" aria-labelledby="wiki-view-series-label" />
                            </div>
                            <label id="wiki-view-slider-label" className="series-slider-wrap">
                                <span id="wiki-view-slider-readout" className="series-slider-readout" />
                                <input
                                    id="wiki-view-slider"
                                    type="range"
                                    min="0"
                                    max="100"
                                    step="1"
                                    defaultValue="100"
                                    aria-label={t('wiki.limitSlider')}
                                />
                            </label>
                            <label id="wiki-view-page-label">
                                {t('wiki.pageLimit')}
                                <input
                                    id="wiki-view-page"
                                    type="number"
                                    min="1"
                                    max="100000"
                                    inputMode="numeric"
                                    aria-label={t('wiki.pageLimitLabel')}
                                />
                            </label>
                            <label id="wiki-view-mode-label">
                                {t('wiki.viewMode')}
                                <select id="wiki-view-mode" aria-label={t('wiki.spoilerFilter')} defaultValue="fiction">
                                    <option value="fiction">{t('wiki.viewFiction')}</option>
                                    <option value="nonfiction">{t('wiki.viewNonfiction')}</option>
                                </select>
                            </label>
                            <button type="button" id="wiki-view-reset" className="series-reset-btn" hidden>
                                {t('wiki.resetToReadingPos')}
                            </button>
                            <p id="wiki-filter-summary" className="wiki-filter-summary" role="status" />
                        </div>
                    </div>

                    <div className="wiki-viewbar">
                        <nav className="wiki-views" aria-label={t('wiki.viewLabel')}>
                            <button id="wiki-read" type="button" aria-pressed="true">
                                <i className="fa-solid fa-book-open" aria-hidden="true" /> {t('wiki.articles')}
                            </button>
                            <button id="wiki-links" type="button" aria-pressed="false">
                                <i className="fa-solid fa-circle-nodes" aria-hidden="true" /> {t('wiki.connections')}
                            </button>
                        </nav>
                        <div className="wiki-viewbar-side">
                            <div id="wiki-writing" className="wiki-writing" hidden>
                                <span id="wiki-writing-note" role="status" />
                                <a href="/calls" id="wiki-writing-watch" className="wiki-watch" hidden>{t('calls.watch')}</a>
                                <label id="wiki-writing-by" hidden>
                                    {t('wikiView.writer')} <select id="wiki-writing-model" />
                                </label>
                                <button type="button" id="wiki-writing-run" />
                            </div>
                            <button type="button" id="wiki-remark-open" aria-expanded="false" aria-controls="wiki-remark" hidden>
                                <i className="fa-solid fa-pen" aria-hidden="true" /> {t('wiki.remarkOpen')}
                            </button>
                        </div>
                    </div>

                    <section id="wiki-remark" aria-label={t('wiki.remarkOpen')} hidden>
                        <form id="wiki-remark-form">
                            <label htmlFor="wiki-remark-text">{t('wiki.remarkLabel')}</label>
                            <textarea id="wiki-remark-text" rows={2} maxLength={2000} placeholder={t('wiki.remarkExample')} aria-describedby="wiki-remark-hint" />
                            <p id="wiki-remark-hint" role="status" />
                            <div className="wiki-remark-actions">
                                <button type="submit" id="wiki-remark-send" />
                                <button type="button" id="wiki-remark-cancel">{t('common.cancel')}</button>
                            </div>
                        </form>
                        <div id="wiki-remark-state" tabIndex={-1} hidden>
                            <p id="wiki-remark-said" />
                            <p id="wiki-remark-note" role="status" />
                            <dl>
                                <div>
                                    <dt>{t('wiki.remarkAsked')}</dt>
                                    <dd><ul id="wiki-remark-asked" /></dd>
                                </div>
                                <div>
                                    <dt>{t('wiki.remarkChanged')}</dt>
                                    <dd><ul id="wiki-remark-changed" /></dd>
                                </div>
                            </dl>
                            <div className="wiki-remark-actions">
                                <button type="button" id="wiki-remark-end" />
                                <button type="button" id="wiki-remark-again" />
                                <a href="/calls" id="wiki-remark-watch" className="wiki-watch">{t('calls.watch')}</a>
                            </div>
                        </div>
                    </section>

                    <section id="wiki-map" hidden tabIndex={-1} aria-label={t('wiki.mapLabel')}>
                        <div id="wiki-context-maps" className="wiki-context-maps" hidden />
                        <div className="wiki-map-shell">
                            <div className="wiki-map-toolbar">
                                <div className="wiki-tools">
                                    <div className="wiki-search-field">
                                        <svg className="wiki-search-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                            <circle cx="7" cy="7" r="4.8" />
                                            <path d="M10.8 10.8L14 14" />
                                        </svg>
                                        <input
                                            type="search"
                                            id="wiki-query"
                                            placeholder={t('wiki.searchEntry')}
                                            aria-label={t('wiki.searchEntryLabel')}
                                        />
                                    </div>
                                    <select id="wiki-category" aria-label={t('wiki.chooseCategory')} />
                                    <div className="wiki-zoom">
                                        <button type="button" id="wiki-out" aria-label={t('wiki.zoomOut')}>−</button>
                                        <button type="button" id="wiki-fit" aria-label={t('wiki.fitMap')}>{t('wikiPage.percent', { n: 100 })}</button>
                                        <button type="button" id="wiki-in" aria-label={t('wiki.zoomIn')}>+</button>
                                    </div>
                                </div>

                                <div className="wiki-filters">
                                    <label id="wiki-focus-label">
                                        <input type="checkbox" id="wiki-focus" />
                                        <span />
                                    </label>
                                    <label id="wiki-shared-label">
                                        <input type="checkbox" id="wiki-shared" defaultChecked />
                                        {t('wiki.showSharedSources')}
                                    </label>
                                    <label id="wiki-atlas-entries-label" hidden>
                                        <input type="checkbox" id="wiki-atlas-entries" defaultChecked />
                                        {t('wiki.includeWikiEntries')}
                                    </label>
                                    <label id="wiki-atlas-spoiler-label" hidden>
                                        <input type="checkbox" id="wiki-atlas-spoiler" />
                                        {t('wiki.spoilerFreeMap')}
                                    </label>
                                </div>
                            </div>

                            <div className="wiki-stage-frame">
                                <div id="wiki-map-selection" hidden>
                                    <button type="button" id="wiki-map-reset" hidden>{t('wiki.overview')}</button>
                                    <span id="wiki-map-name" role="status" />
                                    <button type="button" id="wiki-map-open" hidden>{t('wiki.openEntry')}</button>
                                </div>

                                <div id="wiki-pan">
                                    <div id="wiki-canvas" />
                                </div>
                            </div>

                            <footer className="wiki-map-footer">
                                <div className="wiki-map-caption">
                                    <span id="wiki-tally" role="status" />
                                    <span>{t('wiki.mapLegendLine')}</span>
                                </div>
                                <div id="wiki-legend" />
                            </footer>
                        </div>

                        <section
                            id="wiki-visual-panel"
                            className="wiki-visual-panel"
                            hidden
                            aria-labelledby="wiki-visual-title"
                        >
                            <div className="wiki-visual-bar">
                                <div className="wiki-visual-meta">
                                    <strong id="wiki-visual-title">{t('wiki.visualTitle')}</strong>
                                    <span className="wiki-visual-hint">{t('wiki.visualHint')}</span>
                                </div>
                                <div className="wiki-visual-actions">
                                    <span id="wiki-visual-status" className="wiki-visual-status" role="status" />
                                    <button type="button" id="wiki-visual-generate">
                                        {t('wiki.visualGenerate')}
                                    </button>
                                    <button type="button" id="wiki-visual-clear" hidden>
                                        {t('common.close')}
                                    </button>
                                </div>
                            </div>
                            <div id="wiki-visual-wrap" className="wiki-visual-wrap" hidden>
                                <div id="wiki-visual-caption" className="wiki-visual-caption" />
                                <iframe
                                    id="wiki-visual-frame"
                                    className="wiki-visual-frame"
                                    title={t('wiki.visualFrameTitle')}
                                    sandbox="allow-scripts"
                                    referrerPolicy="no-referrer"
                                />
                            </div>
                        </section>
                    </section>

                    <section id="wiki-topic-index" className="wiki-topic-index" hidden aria-labelledby="wiki-topic-index-title">
                        <h3 id="wiki-topic-index-title">{t('wiki.topicIndex')}</h3>
                        <div id="wiki-topic-index-list" />
                    </section>

                    <section id="wiki-concept" className="wiki-concept" hidden aria-label={t('wiki.connections')} />

                    <div id="wiki-columns">
                        <nav aria-label={t('wiki.contentsLabel')} id="wiki-index">
                            <select id="wiki-jump" aria-label={t('wiki.choosePage')} />
                            <input type="search" id="wiki-index-filter" placeholder={t('wiki.findPage')} aria-label={t('wiki.findPage')} autoComplete="off" />
                            <div id="wiki-index-list" />
                        </nav>
                        <article id="wiki-article" tabIndex={-1} />
                    </div>

                    <details id="wiki-references">
                        <summary id="wiki-coverage" />
                        <div id="wiki-citations" />
                    </details>
                </section>

                <div id="wiki-atlas-secondary" hidden>
                    <div className="atlas-utility-bar">
                        <details id="wiki-audit" hidden>
                            <summary id="wiki-audit-label" />
                            <div className="atlas-drawer-body">
                                <div id="wiki-audit-list" />
                            </div>
                        </details>
                        <details id="wiki-atlas-search">
                            <summary>
                                {t('wiki.searchSettings')} <span id="wiki-atlas-engine" />
                            </summary>
                            <div className="atlas-drawer-body">
                                <label>
                                    <input type="checkbox" id="wiki-atlas-hybrid" disabled /> {t('wiki.hybridSearch')}
                                </label>
                                <p>{t('wiki.hybridHint')}</p>
                                <form id="wiki-atlas-search-form">
                                    <input type="search" aria-label={t('wiki.tryNoteSearch')}
                                        placeholder={t('wiki.tryNoteSearch')} maxLength={260} required />
                                    <button type="submit">{t('common.search')}</button>
                                </form>
                                <p id="wiki-atlas-search-status" role="status" />
                                <div id="wiki-atlas-hits" />
                            </div>
                        </details>
                        <div id="wiki-atlas-vault" className="atlas-vault" hidden>
                            <span id="wiki-atlas-vault-info" />
                            <button type="button" id="wiki-atlas-vault-export">
                                {t('wiki.exportVault')}
                            </button>
                        </div>
                    </div>
                    <section id="wiki-atlas-saved" className="atlas-saved" hidden aria-labelledby="wiki-atlas-saved-label">
                        <h3 id="wiki-atlas-saved-label">{t('wiki.savedMaps')}</h3>
                        <div id="wiki-atlas-versions" />
                    </section>
                </div>
            </div>
        </main>
    );
}
