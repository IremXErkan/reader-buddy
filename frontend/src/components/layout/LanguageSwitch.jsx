import { saveDeviceLanguage } from '/reader-core/reader-device.js';
import { LOCALES, setLocale, t } from '/frontend/src/i18n/index.js';
import { useLocale } from '../../hooks/useLocale.js';

const NAMES = { tr: 'Türkçe', en: 'English' };

export function LanguageSwitch() {
    const locale = useLocale();

    function choose(code) {
        saveDeviceLanguage(code);
        setLocale(code);
    }

    return (
        <div className="language-switch" role="group" aria-label={t('common.languageAria')}>
            {Object.keys(LOCALES).map(code => (
                <button key={code} type="button" lang={code} title={NAMES[code]} aria-label={NAMES[code]}
                    aria-pressed={code === locale} onClick={() => choose(code)}>
                    {code.toUpperCase()}
                </button>
            ))}
        </div>
    );
}
