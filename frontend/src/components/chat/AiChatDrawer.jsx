import { t } from '/frontend/src/i18n/index.js';

export function AiChatDrawer() {
    return (
        <aside id="personal-ai" className="sidebar glass-panel" aria-labelledby="ai-title" aria-hidden="true" inert={true}>
            <header>
                <div>
                    <h2 id="ai-title">{t('chat.title')}</h2>
                    <p id="ai-location" />
                </div>
                <div className="ai-header-actions">
                    <div id="ai-style" className="ai-segment" role="group" aria-label={t('chat.characterStyleAria')} hidden>
                        <button type="button" data-style="svg">{t('chat.characterStyleSvg')}</button>
                        <button type="button" data-style="image">{t('chat.characterStyleImage')}</button>
                    </div>
                    <button type="button" id="ai-new-chat" title={t('chat.newChatTitle')} hidden>
                        {t('chat.newChat')}
                    </button>
                    <button type="button" id="ai-close" aria-label={t('common.close')}>
                        ×
                    </button>
                </div>
            </header>

            <nav aria-label={t('chat.navAria')}>
                <button type="button" data-view="accounts">{t('chat.tabAccounts')}</button>
                <button type="button" data-view="chat">{t('chat.tabChat')}</button>
            </nav>

            <section id="ai-accounts">
                <p>{t('chat.accountsIntro')}</p>
                <div id="ai-connections" />
                <div id="ai-auth-step" hidden>
                    <a id="ai-login-link" rel="noopener noreferrer" target="_blank">
                        {t('chat.openLoginPage')}
                    </a>
                    <p id="ai-auth-info" className="ai-hint" hidden />
                    <p id="ai-device" hidden>
                        {t('chat.deviceCodePrompt')} <strong id="ai-device-code" />
                    </p>
                    <form id="ai-confirm" hidden autoComplete="off">
                        <label id="ai-code-label" htmlFor="ai-code">
                            {t('chat.confirmLabel')}
                        </label>
                        <div className="ai-row">
                            <input
                                id="ai-code"
                                type="text"
                                autoComplete="off"
                                maxLength={2048}
                                required
                                placeholder={t('chat.confirmPlaceholder')}
                            />
                            <button type="submit">{t('chat.confirmSubmit')}</button>
                        </div>
                    </form>
                </div>
                <p className="ai-hint">{t('chat.accountsHint')}</p>
            </section>

            <section id="ai-work" hidden>
                <aside id="ai-sidebar" aria-label={t('chat.historyAria')}>
                    <div className="ai-sidebar-head">
                        <strong>{t('chat.chatsHeading')}</strong>
                        <button type="button" id="ai-sidebar-new">{t('chat.newChat')}</button>
                    </div>
                    <div id="ai-chat-list" role="list" />
                    <button type="button" id="ai-chat-more" hidden />
                </aside>

                <div id="ai-main">
                    <div className="ai-row ai-toolbar">
                        <button type="button" id="ai-chats-toggle" aria-expanded="false">
                            {t('chat.chatsHeading')} (<span id="ai-chats-count">0</span>)
                        </button>
                        <select id="ai-provider" aria-label={t('chat.providerAria')} />
                        <label id="ai-model-label" hidden>
                            <select id="ai-model" aria-label={t('chat.modelAria')} />
                        </label>
                        <button
                            type="button"
                            id="ai-delete-active"
                            title={t('chat.deleteChat')}
                            aria-label={t('chat.deleteChat')}
                            hidden
                        >
                            <i className="fa-solid fa-trash-can" aria-hidden="true" />
                        </button>
                    </div>

                    <div id="ai-delete-bar" className="ai-delete-bar" hidden>
                        <span>{t('chat.deleteConfirmText')}</span>
                        <button type="button" id="ai-delete-confirm" className="danger-btn">
                            {t('common.delete')}
                        </button>
                        <button type="button" id="ai-delete-cancel">{t('chat.giveUp')}</button>
                    </div>

                    <div id="ai-character-bar" className="ai-row" hidden>
                        <button type="button" id="ai-who" aria-haspopup="menu" aria-expanded="false" aria-controls="ai-who-menu" />
                        <button type="button" id="ai-sound" aria-pressed="true" hidden />
                        <div id="ai-who-menu" role="menu" aria-label={t('chat.characterMenuAria')} hidden />
                    </div>

                    <div id="ai-stage" hidden>
                        <div id="ai-face" aria-hidden="true" />
                        <p id="ai-stage-note" role="status" hidden />
                        <div className="ai-stage-tools">
                            <button type="button" id="ai-redraw" hidden />
                            <select id="ai-voice" aria-label={t('chat.characterVoiceAria')} hidden />
                        </div>
                    </div>

                    <details id="ai-scope">
                        <summary id="ai-scope-summary">{t('chat.scopeSummaryDefault')}</summary>
                        <div className="ai-scope-controls">
                            <label>
                                {t('chat.scopeLabel')}
                                <select id="ai-scope-mode" aria-label={t('chat.scopeAria')} defaultValue="auto">
                                    <option value="auto">{t('chat.scopeAuto')}</option>
                                    <option value="series">{t('chat.scopeSeries')}</option>
                                    <option value="selected">{t('chat.scopeSelected')}</option>
                                    <option value="library">{t('chat.scopeLibrary')}</option>
                                    <option value="book">{t('chat.scopeBook')}</option>
                                </select>
                            </label>
                            <div className="ai-row">
                                <span>{t('chat.spoilerProtection')}</span>
                                <button type="button" id="ai-spoiler-toggle" aria-pressed="true">
                                    {t('chat.spoilerSystemPrompt')}
                                </button>
                            </div>
                            <small className="ai-hint">{t('chat.spoilerHint')}</small>
                            <div id="ai-scope-books-wrap" hidden>
                                <div className="ai-row ai-scope-actions">
                                    <small>{t('chat.scopeBooksHeading')}</small>
                                    <div>
                                        <button type="button" id="ai-scope-all">{t('chat.selectAll')}</button>
                                        <button type="button" id="ai-scope-none">{t('chat.clearAll')}</button>
                                    </div>
                                </div>
                                <div id="ai-scope-book-list" />
                            </div>
                        </div>
                    </details>

                    <details id="ai-context">
                        <summary id="ai-context-title" />
                        <textarea
                            id="ai-passage"
                            aria-label={t('chat.passageAria')}
                            maxLength={12000}
                            rows={5}
                        />
                        <button type="button" id="ai-refresh">{t('chat.refreshPassage')}</button>
                    </details>

                    <div id="ai-log" aria-live="polite" aria-label={t('chat.logAria')} />

                    <form id="ai-form">
                        <textarea
                            id="ai-question"
                            aria-label={t('chat.question')}
                            placeholder={t('chat.questionPlaceholder')}
                            rows={2}
                            maxLength={3000}
                        />
                        <div className="ai-row">
                            <small id="ai-sharing" />
                            <button type="submit" id="ai-send">{t('chat.send')}</button>
                        </div>
                    </form>
                </div>
            </section>

            <footer>
                <span id="ai-status" role="status" />
                <button type="button" hidden id="ai-stop">{t('common.cancel')}</button>
            </footer>
        </aside>
    );
}
