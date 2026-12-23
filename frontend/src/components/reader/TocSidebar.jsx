import { t } from '/frontend/src/i18n/index.js';

export function TocSidebar() {
    return (
        <div id="toc-sidebar" className="glass-panel sidebar" aria-hidden="true">
            <div className="sidebar-header">
                <h2>{t('reader.toc')}</h2>
                <button type="button" id="toc-close" className="close-btn" aria-label={t('common.close')}>
                    <i className="fa-solid fa-xmark" aria-hidden="true" />
                </button>
            </div>
            <div className="book-search" role="search">
                <i className="fa-solid fa-magnifying-glass" aria-hidden="true" />
                <input
                    type="search"
                    id="book-search-input"
                    placeholder={t('reader.searchPlaceholder')}
                    aria-label={t('reader.searchAria')}
                    autoComplete="off"
                    spellCheck={false}
                    enterKeyHint="search"
                />
                <button
                    type="button"
                    id="book-search-clear"
                    className="close-btn"
                    title={t('reader.searchClear')}
                    aria-label={t('reader.searchClear')}
                    hidden
                >
                    <i className="fa-solid fa-xmark" aria-hidden="true" />
                </button>
            </div>
            <p id="book-search-status" className="book-search-status" role="status" aria-live="polite" hidden />
            <div className="toc-content" id="toc-content">
                <ol id="book-search-results" className="book-search-results" aria-label={t('reader.searchResultsAria')} hidden />
                <ul id="toc-list" />
            </div>
        </div>
    );
}
