import { ArrowRight, BookOpen, CornerUpLeft, Network, StickyNote, X } from 'lucide-react';
import { t } from '/frontend/src/i18n/index.js';

const topics = [
    { key: 'library', Icon: BookOpen, href: '/' },
    { key: 'notes', Icon: StickyNote, href: '/notes' },
    { key: 'reader', Icon: CornerUpLeft, href: '/?continue-reading' },
    { key: 'atlas', Icon: Network, href: '/wiki?library' }
];

export function GuideDialog({ dialog }) {
    return (
        <dialog ref={dialog} id="library-guide" className="modal-overlay" aria-labelledby="library-guide-title">
            <div className="glass-panel modal-card library-guide-card">
                <header className="modal-header">
                    <h2 id="library-guide-title">{t('guide.title')}</h2>
                    <form method="dialog">
                        <button type="submit" className="close-btn" aria-label={t('common.close')}>
                            <X size={20} aria-hidden="true" />
                        </button>
                    </form>
                </header>
                <div className="library-guide-topics">
                    {topics.map(({ key, Icon, href }) => (
                        <section key={key} aria-labelledby={`guide-${key}-title`}>
                            <h3 id={`guide-${key}-title`}>
                                <Icon size={18} aria-hidden="true" /> {t(`guide.${key}.title`)}
                            </h3>
                            <p>{t(`guide.${key}.summary`)}</p>
                            <a id={`guide-${key}-link`} href={href}>
                                {t(`guide.${key}.action`)} <ArrowRight size={15} aria-hidden="true" />
                            </a>
                            {key === 'atlas' && <small id="guide-atlas-unavailable" hidden>{t('guide.atlas.unavailable')}</small>}
                        </section>
                    ))}
                </div>
            </div>
        </dialog>
    );
}
