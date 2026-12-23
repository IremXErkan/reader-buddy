'use strict';
// The language of the request being answered. The browser sends its interface language with every API call
// (frontend/src/services/api.js); texts come from the same dictionary as the interface. Work a request starts keeps
// its language, everything else (extension, worker, background jobs) stays Turkish.

const { AsyncLocalStorage } = require('node:async_hooks');
const i18n = require('../../../frontend/src/i18n/index.js');

const LANGUAGE_HEADER = 'X-Reader-Language';
const requestLocale = new AsyncLocalStorage();
i18n.setLocaleSource(() => requestLocale.getStore());

const withLocale = (code, run) => requestLocale.run(i18n.isLocale(code) ? code : i18n.DEFAULT_LOCALE, run);

function localeFromRequest(req, res, next) {
    withLocale(req.get(LANGUAGE_HEADER), next);
}

/** A text that is kept and read later, perhaps in another language: worded() puts it into words for whoever asks. Its
 *  params may hold such texts too, and lists of them. */
const textKey = (key, params) => ({ key, ...(params ? { params } : {}) });
function worded(text) {
    if (Array.isArray(text)) return text.map(worded).join(', ');
    if (!text?.key) return text;
    return i18n.t(text.key, text.params && Object.fromEntries(Object.entries(text.params).map(([name, value]) => [name, worded(value)])));
}

module.exports = { t: i18n.t, textKey, worded, getLocale: i18n.getLocale, withLocale, localeFromRequest };
