// Text-layer tiers and human-readable language labels shared by the server and PDF text panel.
import { getLocale, t } from '../frontend/src/i18n/index.js';

const TIER_KEYS = { low: 'tierLow', mid: 'tierMid', high: 'tierHigh' };
export const TIERS = Object.keys(TIER_KEYS);
const LANGUAGE_NAMES = Object.fromEntries(['tr', 'en'].map(code => [code, new Intl.DisplayNames([code], { type: 'language' })]));
const STAGES = {
    extract: 'stageExtract', layout: 'stageLayout', page: 'stagePage', read: 'stageRead', finish: 'stageFinish', write: 'stageWrite'
};

/** A level's name; text made at several levels has none of its own (tier null). */
export const tierTitle = tier => t('textLayer.' + (TIER_KEYS[tier] || 'tierMixed'));

export function pageRanges(pages) {
    const ranges = [];
    for (const page of pages) {
        const last = ranges.at(-1);
        if (last && page === last[1] + 1) last[1] = page;
        else ranges.push([page, page]);
    }
    return ranges.map(([from, to]) => from === to ? String(from) : `${from}–${to}`).join(', ');
}

export function textLayerJobLabel(job) {
    const parts = [
        t('common.page', { page: pageRanges(job.pages) }), tierTitle(job.tier),
        job.language && job.language !== 'auto' ? languageName(job.language) : null,
        job.mode === 'compute' ? t('textLayer.onMyComputer') : null
    ].filter(Boolean);
    let detail = t('textLayer.jobReady');
    if (job.status === 'pending') detail = t(job.mode === 'compute' ? 'textLayer.jobWaitingWorker' : 'textLayer.jobQueued');
    if (job.status === 'processing') {
        const { stage, done, total } = job.progress || {};
        detail = t('textLayer.' + (STAGES[stage] || 'stageOther')) + (total ? ` ${done}/${total}` : '');
    }
    if (job.status === 'failed') detail = t('textLayer.jobFailed', { error: job.error || t('textLayer.unknownError') });
    return parts.join(' · ') + ' · ' + detail;
}

/** Tesseract language codes as names: "tur" -> "Türkçe", "deu_latf" -> "Almanca (latf)", "tur+eng" -> "Türkçe + İngilizce". */
export function languageName(code) {
    return code.split('+').map(part => {
        const [base, variant] = part.split('_');
        let name = base;
        try { name = LANGUAGE_NAMES[getLocale()].of(base) || base; } catch {}
        return variant ? `${name} (${variant})` : name;
    }).join(' + ');
}
