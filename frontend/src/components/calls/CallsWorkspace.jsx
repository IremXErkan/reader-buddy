import { ArrowDown, ArrowLeft } from 'lucide-react';
import { t } from '/frontend/src/i18n/index.js';

export function CallsWorkspace() {
    return (
        <main id="calls-view" aria-labelledby="calls-title" hidden>
            <div id="calls-shelf">
                {/* Not an <h1>: Edge Read Aloud starts at the page's first one, hidden or not. */}
                <div id="calls-title" role="heading" aria-level="1">{t('calls.title')}</div>
                <input type="search" id="calls-filter" placeholder={t('calls.filter')} aria-label={t('calls.filter')} hidden />
                <p id="calls-note" role="status" />
                <div id="calls-list" />
            </div>
            <section id="calls-output" aria-labelledby="calls-name" hidden>
                <header>
                    <button type="button" id="calls-back">
                        <ArrowLeft size={16} aria-hidden="true" /> {t('calls.title')}
                    </button>
                    <h2 id="calls-name" />
                    <p id="calls-about" />
                </header>
                <div id="calls-log" role="region" aria-label={t('calls.output')} tabIndex={0}>
                    <p id="calls-end" role="status" />
                </div>
                <form id="calls-form">
                    <button type="button" id="calls-to-end" hidden>
                        <ArrowDown size={14} aria-hidden="true" /> {t('calls.toEnd')}
                    </button>
                    <textarea id="calls-question" rows={1} maxLength={8000}
                        placeholder={t('calls.askLabel')} aria-label={t('calls.askLabel')} aria-describedby="calls-form-note" />
                    <button type="submit" id="calls-send" className="library-primary">{t('calls.ask')}</button>
                    <p id="calls-form-note" role="status" />
                </form>
            </section>
        </main>
    );
}
