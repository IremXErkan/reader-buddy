import { BookOpen, Bookmark, LayoutGrid, LibraryBig, List, Plus, Search, Trash2, X } from 'lucide-react';
import { LIBRARY_BOOK_TYPES } from '/reader-core/book-metadata.js';
import { t } from '/frontend/src/i18n/index.js';

export function LibraryGrid() {
    return (
        <>
            <div id="loading-overlay" style={{ display: 'none' }}>
                <div className="loader-spinner" />
                <p id="loading-text">{t('library.processing')}</p>
            </div>
            <main className="library-shelf">
                <section id="library-resume" aria-labelledby="library-resume-title" hidden />
                <div className="library-shelf-heading">
                    <div>
                        <div className="library-heading" role="heading" aria-level={1}>{t('nav.library')}</div>
                        <p id="library-count" aria-live="polite" hidden />
                    </div>
                    <div className="library-heading-actions">
                        <button id="library-to-read" className="library-classify-button" type="button"
                            aria-controls="library-grid" aria-pressed="false" hidden>
                            <Bookmark size={15} aria-hidden="true" /> {t('library.toRead')}
                        </button>
                        <select id="library-shelf-filter" className="library-sort" aria-label={t('library.shelfLabel')} defaultValue="all" hidden>
                            <option value="all">{t('library.allShelves')}</option>
                            <option value="">{t('library.noShelf')}</option>
                        </select>
                        <button id="library-shelf-delete" className="library-classify-button" type="button" hidden>
                            <Trash2 size={15} aria-hidden="true" /> {t('library.shelfDelete')}
                        </button>
                        <button id="library-shelf-toggle" className="library-classify-button" type="button"
                            aria-expanded="false" aria-controls="library-shelf-form" hidden>
                            <Plus size={15} aria-hidden="true" /> {t('library.shelfCreate')}
                        </button>
                        <button id="library-classify" className="library-classify-button" type="button" hidden>
                            {t('library.classifyUnassigned')}
                        </button>
                    </div>
                </div>
                <form id="library-shelf-form" hidden>
                    <label htmlFor="library-shelf-name">{t('library.shelfName')}</label>
                    <input id="library-shelf-name" maxLength={80} placeholder={t('library.shelfNameHint')} required />
                    <button className="library-primary" type="submit">{t('common.save')}</button>
                </form>
                <p id="library-shelf-status" role="status" />
                <div id="library-shelf-controls" hidden>
                    <div className="library-search">
                        <Search size={17} aria-hidden="true" />
                        <input id="library-search" type="search" maxLength={200} autoComplete="off"
                            aria-label={t('library.searchLabel')} placeholder={t('library.searchPlaceholder')} />
                        <button id="library-search-clear" type="button" aria-label={t('library.searchClear')} hidden>
                            <X size={16} aria-hidden="true" />
                        </button>
                    </div>
                    <div className="library-shelf-filters">
                        <select id="library-type-filter" className="library-sort" aria-label={t('library.typeFilter')} defaultValue="all">
                            <option value="all">{t('library.typeAll')}</option>
                            {LIBRARY_BOOK_TYPES.map(type => <option key={type} value={type}>{t(`library.types.${type}`)}</option>)}
                            <option value="">{t('library.typeUnassigned')}</option>
                        </select>
                        <select id="library-sort" className="library-sort" aria-label={t('nav.sortAria')} defaultValue="recent">
                            <option value="recent">{t('nav.sortRecent')}</option>
                            <option value="added">{t('nav.sortAdded')}</option>
                            <option value="title">{t('nav.sortTitle')}</option>
                            <option value="custom">{t('nav.sortCustom')}</option>
                        </select>
                        <div id="library-view-switch" role="group" aria-label={t('library.viewLabel')}>
                            <button type="button" data-view="covers" title={t('library.covers')} aria-pressed="true">
                                <LayoutGrid size={16} aria-hidden="true" /> <span>{t('library.covers')}</span>
                            </button>
                            <button type="button" data-view="list" title={t('library.list')} aria-pressed="false">
                                <List size={17} aria-hidden="true" /> <span>{t('library.list')}</span>
                            </button>
                            <button type="button" data-view="series" title={t('library.series')} aria-pressed="false">
                                <LibraryBig size={17} aria-hidden="true" /> <span>{t('library.series')}</span>
                            </button>
                        </div>
                    </div>
                </div>
                <p id="library-classify-status" role="status" />
                <div className="library-grid" id="library-grid" />
                <div id="library-notice" role="status" hidden />
                <p id="library-to-read-empty" className="library-message" hidden>{t('library.toReadEmpty')}</p>
                <p id="library-type-empty" className="library-message" hidden>{t('library.typeEmpty')}</p>
                <p id="library-shelf-empty" className="library-message" hidden>{t('library.shelfEmpty')}</p>
                <p id="library-search-empty" className="library-message" hidden>{t('library.searchEmpty')}</p>
                <div id="library-empty" hidden>
                    <BookOpen size={30} strokeWidth={1.5} aria-hidden="true" />
                    <h2>{t('library.empty')}</h2>
                    <p>{t('library.emptyHint')}</p>
                    <button className="library-primary" type="button" onClick={() => document.getElementById('book-upload').click()}>
                        <Plus size={17} aria-hidden="true" /> {t('nav.addBook')}
                    </button>
                </div>
            </main>
        </>
    );
}
