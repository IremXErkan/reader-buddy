import { useEffect, useRef } from 'react';
import { ChevronDown, LogOut, MessageCircle, Plus, Puzzle, Shield, SquareTerminal, UserRound } from 'lucide-react';
import { t } from '/frontend/src/i18n/index.js';
import { LanguageSwitch } from './LanguageSwitch.jsx';
import { GuideDialog } from './GuideDialog.jsx';

export function Navbar() {
    const account = useRef(null);
    const accountToggle = useRef(null);
    const upload = useRef(null);
    const guide = useRef(null);

    useEffect(() => {
        function closeOutside(event) {
            if (!account.current.contains(event.target)) account.current.open = false;
        }

        document.addEventListener('click', closeOutside);
        return () => document.removeEventListener('click', closeOutside);
    }, []);

    return (
        <header className="library-header">
            <a className="library-title" href="/" aria-label={t('brand')}>
                <img
                    src="/reader-core/logo.svg"
                    alt=""
                    className="brand-logo"
                    width="36"
                    height="36"
                    aria-hidden="true"
                />
                <span>{t('brand')}</span>
            </a>
            <nav id="library-tabs" aria-label={t('nav.booksAria')}>
                <a href="/" aria-current="page">{t('nav.library')}</a>
                <a id="library-notes-link" href="/notes">{t('notes.libraryTitle')}</a>
                <a id="library-wiki" href="/wiki">
                    {t('nav.wiki')}
                </a>
                <button type="button" aria-haspopup="dialog" aria-controls="library-guide" onClick={() => guide.current.showModal()}>
                    {t('guide.title')}
                </button>
            </nav>
            <div className="library-actions">
                <button className="library-primary" id="library-add-book" type="button" onClick={() => upload.current.click()}>
                    <Plus size={17} aria-hidden="true" /> <span>{t('nav.addBook')}</span>
                </button>
                <button className="library-shortcut" type="button" id="library-ai" title={t('nav.ai')}
                    aria-controls="personal-ai" aria-expanded="false" hidden>
                    <MessageCircle size={16} aria-hidden="true" /> <span>{t('nav.ai')}</span>
                </button>
                <button className="library-shortcut" type="button" id="extension-open" title={t('nav.extensionTitle')}
                    aria-haspopup="dialog" aria-controls="extension-modal">
                    <Puzzle size={16} aria-hidden="true" /> <span>{t('nav.extension')}</span>
                </button>
                <LanguageSwitch />
                <details
                    className="library-account" ref={account}
                    onKeyDown={event => {
                        if (event.key !== 'Escape' || !account.current.open) return;
                        account.current.open = false;
                        accountToggle.current.focus();
                    }}
                >
                    <summary className="library-account-toggle" ref={accountToggle}>
                        <UserRound size={18} aria-hidden="true" />
                        <span>{t('nav.account')}</span>
                        <ChevronDown size={14} aria-hidden="true" />
                    </summary>
                    <div className="library-account-menu" onClick={event => {
                        if (event.target.closest('button, a')) account.current.open = false;
                    }}>
                        <span id="user-email-display" style={{ display: 'none' }} />
                        <p id="library-local-account" hidden>{t('nav.noLocalAccount')}</p>
                        <a id="library-calls" href="/calls" hidden>
                            <SquareTerminal size={16} aria-hidden="true" /> {t('calls.title')}
                        </a>
                        <a id="admin-link" href="/admin" hidden>
                            <Shield size={16} aria-hidden="true" /> {t('nav.admin')}
                        </a>
                        <button type="button" id="logout-btn" style={{ display: 'none' }}>
                            <LogOut size={16} aria-hidden="true" /> {t('common.signOut')}
                        </button>
                    </div>
                </details>
                <input
                    ref={upload}
                    type="file"
                    id="book-upload"
                    accept=".epub,.pdf,.html,.htm,.htmlz,.zip"
                    multiple
                    hidden
                />
            </div>
            <GuideDialog dialog={guide} />
        </header>
    );
}
