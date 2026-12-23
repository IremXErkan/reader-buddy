import { LanguageSwitch } from '../layout/LanguageSwitch.jsx';
import { t } from '/frontend/src/i18n/index.js';

export function AuthModal() {
    return (
        <div id="auth-modal" className="auth-overlay" style={{ display: 'none' }}>
            <div className="auth-card glass-panel">
                <img
                    src="/reader-core/logo.svg"
                    alt=""
                    className="auth-brand-logo"
                    width="56"
                    height="56"
                    aria-hidden="true"
                />
                <LanguageSwitch />
                <h2 id="auth-title">{t('auth.title')}</h2>
                <p id="auth-subtitle">{t('auth.subtitle')}</p>

                <form id="auth-form">
                    <input
                        type="email"
                        id="auth-email"
                        placeholder={t('auth.emailPlaceholder')}
                        required
                        autoComplete="email"
                    />
                    <input
                        type="password"
                        id="auth-password"
                        placeholder={t('auth.passwordPlaceholder')}
                        required
                        autoComplete="current-password"
                        minLength={6}
                    />
                    <input
                        type="password"
                        id="auth-password-confirm"
                        placeholder={t('auth.passwordConfirmPlaceholder')}
                        autoComplete="new-password"
                        minLength={6}
                        hidden
                    />
                    <button type="submit" id="auth-submit-btn" className="upload-btn">
                        {t('auth.submitLogin')}
                    </button>
                </form>

                <div id="auth-error" className="auth-error" style={{ display: 'none' }} role="alert" />
                <p className="auth-switch">
                    <span id="auth-mode-question">{t('auth.switchQuestion')}</span>{' '}
                    <button type="button" id="auth-mode-toggle" className="auth-link">
                        {t('auth.switchCreate')}
                    </button>
                </p>
            </div>
        </div>
    );
}
