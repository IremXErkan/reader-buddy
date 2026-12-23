import { t } from '/frontend/src/i18n/index.js';

export function TtsPlayer() {
    return (
        <div id="tts-player" className="glass-panel tts-player-card" role="group" aria-label={t('tts.groupAria')}>
            <div className="tts-row">
                <button
                    type="button"
                    className="tts-btn"
                    id="tts-prev-sentence"
                    title={t('tts.prevParagraph')}
                    aria-label={t('tts.prevParagraph')}
                    disabled
                >
                    <i className="fa-solid fa-backward-step" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="tts-btn"
                    id="tts-next-sentence"
                    title={t('tts.nextParagraph')}
                    aria-label={t('tts.nextParagraph')}
                    disabled
                >
                    <i className="fa-solid fa-forward-step" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="tts-btn close-tts-btn"
                    id="tts-close"
                    title={t('tts.stop')}
                    aria-label={t('tts.stop')}
                    disabled
                >
                    <i className="fa-solid fa-xmark" aria-hidden="true" />
                </button>
            </div>
            <label className="tts-control-group" title={t('tts.speed')}>
                <i className="fa-solid fa-gauge-high" aria-hidden="true" />
                <select id="tts-speed" aria-label={t('tts.speed')} defaultValue="1.0">
                    <option value="0.75">0.75x</option>
                    <option value="1.0">1.0x</option>
                    <option value="1.25">1.25x</option>
                    <option value="1.5">1.5x</option>
                    <option value="1.75">1.75x</option>
                    <option value="2.0">2.0x</option>
                    <option value="2.25">2.25x</option>
                    <option value="2.5">2.5x</option>
                    <option value="2.75">2.75x</option>
                    <option value="3.0">3.0x</option>
                    <option value="3.5">3.5x</option>
                    <option value="4.0">4.0x</option>
                </select>
            </label>
            <label className="tts-control-group" title={t('tts.source')} hidden>
                <i className="fa-solid fa-cloud" aria-hidden="true" />
                <select id="tts-engine" aria-label={t('tts.source')} defaultValue="api">
                    <option value="api">{t('tts.engineApi')}</option>
                    <option value="browser">{t('tts.engineBrowser')}</option>
                </select>
            </label>
            <label className="tts-control-group" title={t('tts.voice')}>
                <i className="fa-solid fa-volume-high" aria-hidden="true" />
                <select id="tts-voice" aria-label={t('tts.voice')} />
            </label>
        </div>
    );
}
