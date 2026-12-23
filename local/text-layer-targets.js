'use strict';

const { httpError } = require('./src/utils/http-error');
const { TIERS, tierTitle, languageName } = require('../reader-core/text-layer-meta.mjs');
const { t } = require('./src/utils/locale');

function textLayerCapabilities({ mode, installed, languages, remote }) {
    const places = Object.fromEntries(TIERS.map(tier => {
        const choices = [];
        if (tier === 'low' ? languages.length : installed) choices.push(mode);
        if (remote && tier !== 'low') choices.push('compute');
        return [tier, choices];
    }));
    return {
        mode, places, languages: languages.map(code => ({ code, name: languageName(code) })),
        // Keep the flags consumed by older Reader tabs.
        low: places.low.length > 0, mid: places.mid.length > 0, high: places.high.length > 0,
        cpu: installed, here: installed, compute: remote
    };
}

function processingPlace(tier, place, capabilities) {
    const target = place ?? capabilities.mode;
    if (![capabilities.mode, ...(capabilities.mode === 'vps' ? ['compute'] : [])].includes(target) ||
        (target === 'compute' && tier === 'low')) {
        throw httpError(400, t('server.badPlace'));
    }
    if (!capabilities.places[tier].includes(target)) {
        if (target === 'compute') throw httpError(503, t('server.noWorker'));
        const engine = { low: 'Tesseract', mid: 'PP-OCR', high: 'GLM-OCR' }[tier];
        throw httpError(503, t('server.engineNeeded', { tier: tierTitle(tier), engine }));
    }
    return target;
}

module.exports = { textLayerCapabilities, processingPlace };
