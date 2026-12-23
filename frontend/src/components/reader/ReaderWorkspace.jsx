import { t } from '/frontend/src/i18n/index.js';

export function ReaderWorkspace() {
    return (
        <div id="reader-view" style={{ display: 'none' }}>
            <div id="progress-container">
                <div id="progress-bar" />
            </div>

            <button type="button" id="link-return-toast" className="link-return-button"
                data-reading-label={t('reader.returnToReading')} data-page-label={t('reader.returnToPreviousPage')} hidden>
                <i className="fa-solid fa-arrow-rotate-left" aria-hidden="true" />
                <span>{t('reader.returnToReading')}</span>
            </button>
            <button
                type="button"
                className="icon-btn"
                id="toc-toggle"
                title={t('reader.toc')}
                aria-label={t('reader.toc')}
            >
                <i className="fa-solid fa-list-ul" aria-hidden="true" />
            </button>
            <button
                type="button"
                className="icon-btn"
                id="tts-toggle"
                data-state="idle"
                aria-controls="tts-player"
                title={t('reader.readAloud')}
                aria-label={t('reader.readAloud')}
                style={{ color: 'white' }}
            >
                <i className="fa-solid fa-headphones" aria-hidden="true" />
            </button>
            <button
                type="button"
                className="icon-btn"
                id="settings-toggle"
                title={t('reader.settings')}
                aria-label={t('reader.settings')}
                style={{ color: 'white' }}
            >
                <i className="fa-solid fa-gear" aria-hidden="true" />
            </button>

            <div className="page-turn-zone prev">
                <button
                    type="button"
                    className="paged-nav-btn"
                    id="paged-prev-btn"
                    title={t('reader.prevPage')}
                    aria-label={t('reader.prevPage')}
                >
                    <i className="fa-solid fa-chevron-left" aria-hidden="true" />
                </button>
            </div>
            <div className="page-turn-zone next">
                <button
                    type="button"
                    className="paged-nav-btn"
                    id="paged-next-btn"
                    title={t('reader.nextPage')}
                    aria-label={t('reader.nextPage')}
                >
                    <i className="fa-solid fa-chevron-right" aria-hidden="true" />
                </button>
            </div>

            <button
                type="button"
                id="paged-indicator"
                className="glass-panel paged-indicator"
                title={t('reader.pageJumpTitle')}
                aria-label={t('reader.pageJumpAria')}
            >
                <span id="paged-page-text">{t('app.pageOf', { page: 1, total: 1 })}</span>
                <i
                    className="fa-solid fa-arrow-up-right-from-square"
                    aria-hidden="true"
                    style={{ fontSize: '0.72rem', marginLeft: '6px', opacity: 0.7 }}
                />
            </button>

            <div id="reader-nav-hit-area" />
            <div id="reader-nav">
                <button
                    type="button"
                    className="icon-btn"
                    id="back-to-library"
                    title={t('reader.backToLibrary')}
                    aria-label={t('reader.backToLibrary')}
                >
                    <i className="fa-solid fa-arrow-left" aria-hidden="true" />
                </button>
                <div id="current-book-title">{t('reader.defaultBookTitle')}</div>
                <div className="nav-actions">
                    <button
                        type="button"
                        id="book-ai"
                        className="icon-btn"
                        title={t('reader.bookChat')}
                        aria-label={t('reader.bookChat')}
                        aria-controls="personal-ai"
                        aria-expanded="false"
                        hidden
                    >
                        <i className="fa-regular fa-comments" aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-btn" id="book-notes-toggle"
                        title={t('notes.title')} aria-label={t('notes.title')} aria-controls="book-notes-modal">
                        <i className="fa-regular fa-note-sticky" aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        className="icon-btn"
                        id="bookmark-toggle"
                        title={t('reader.bookmarkBtn')}
                        aria-label={t('reader.bookmarkAria')}
                    >
                        <i className="fa-solid fa-bookmark" aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        className="icon-btn"
                        id="open-page-jump"
                        title={t('reader.pageJumpTitle')}
                        aria-label={t('reader.pageJumpAria')}
                    >
                        <i className="fa-solid fa-hashtag" aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        className="icon-btn"
                        id="reader-upload-btn"
                        title={t('reader.addWhileReading')}
                        aria-label={t('reader.addWhileReading')}
                    >
                        <i className="fa-solid fa-plus" aria-hidden="true" />
                    </button>
                </div>
            </div>

            <button type="button" id="reader-note-add" className="library-primary" hidden>
                <i className="fa-regular fa-note-sticky" aria-hidden="true" /> {t('notes.add')}
            </button>

            <div id="bookmark-picker" className="bookmark-picker glass-panel" role="status" hidden>
                <i className="fa-solid fa-bookmark" aria-hidden="true" />
                <span>{t('reader.bookmarkPickerHint')}</span>
                <button type="button" id="bookmark-picker-cancel" className="mode-btn">
                    {t('common.cancel')}
                </button>
            </div>

            <div id="reader-sync-toast" className="reader-sync-toast glass-panel" role="status" aria-live="polite" hidden>
                <i className="fa-solid fa-rotate" aria-hidden="true" />
                <div className="reader-sync-body">
                    <p className="reader-sync-text" />
                    <div className="reader-sync-actions" />
                </div>
                <button
                    type="button"
                    className="close-btn reader-sync-close"
                    title={t('common.close')}
                    aria-label={t('common.close')}
                >
                    <i className="fa-solid fa-xmark" aria-hidden="true" />
                </button>
            </div>

            <div id="book-search-bar" className="book-search-bar glass-panel" role="search" aria-label={t('reader.searchAria')} hidden>
                <i className="fa-solid fa-magnifying-glass" aria-hidden="true" />
                <span id="book-search-bar-query" className="book-search-bar-query" />
                <span id="book-search-bar-count" className="book-search-bar-count" role="status" aria-live="polite" />
                <button
                    type="button"
                    className="icon-btn"
                    id="book-search-prev"
                    title={t('reader.searchPrev')}
                    aria-label={t('reader.searchPrev')}
                >
                    <i className="fa-solid fa-chevron-up" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="icon-btn"
                    id="book-search-next"
                    title={t('reader.searchNext')}
                    aria-label={t('reader.searchNext')}
                >
                    <i className="fa-solid fa-chevron-down" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="icon-btn"
                    id="book-search-list"
                    title={t('reader.searchList')}
                    aria-label={t('reader.searchList')}
                >
                    <i className="fa-solid fa-list-ul" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="icon-btn"
                    id="book-search-close"
                    title={t('reader.searchClose')}
                    aria-label={t('reader.searchClose')}
                >
                    <i className="fa-solid fa-xmark" aria-hidden="true" />
                </button>
            </div>

            <main id="reader-container">
                <div id="book-viewport">
                    <article id="book-content" lang="tr" tabIndex={0} />
                </div>
            </main>
        </div>
    );
}
