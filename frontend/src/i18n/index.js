// The one interface dictionary of Reader: the React shell, reader-core (browser) and the Node server read it.
// Browsers load this file unbundled from /frontend/src/i18n/ (local/src/middleware/static-assets.js), so every module
// shares the same current language. Call t() when a text is shown, never while a module loads.
import tr from './tr.js';
import en from './en.js';

export const LOCALES = { tr, en };
export const DEFAULT_LOCALE = 'tr';

let activeLocale = DEFAULT_LOCALE;
let localeSource = null;
const listeners = new Set();
const liveElements = new Set();        // WeakRefs of the elements in liveTexts
const liveTexts = new WeakMap();       // element -> Map(property -> { text, last })

export const isLocale = code => typeof code === 'string' && Object.hasOwn(LOCALES, code);

export function getLocale() {
    const code = localeSource?.();
    return isLocale(code) ? code : activeLocale;
}

/** The server answers each request in the language of that request (local/src/utils/locale.js). */
export function setLocaleSource(source) {
    localeSource = source;
}

/** BCP 47 tag for dates, numbers and sorting. */
export const localeTag = () => getLocale() === 'en' ? 'en-US' : 'tr-TR';

/** What a new wiki or map is written in, as the wiki's output language list names it. */
export const outputLanguage = () => getLocale() === 'en' ? 'English' : 'Türkçe';

function find(dictionary, key) {
    let value = dictionary;
    for (const part of String(key).split('.')) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
        value = value[part];
    }
    return typeof value === 'string' ? value : undefined;
}

/**
 * The text of a key in the current language, in Turkish when that language lacks it. {name} takes params.name.
 * With count: 1 a language may word it differently under the same key + "One".
 */
export function t(key, params = null) {
    const dictionary = LOCALES[getLocale()];
    const text = (params?.count === 1 ? find(dictionary, key + 'One') : undefined) ?? find(dictionary, key) ?? find(tr, key);
    if (text === undefined) return key;
    return params ? text.replace(/\{(\w+)\}/gu, (whole, name) => Object.hasOwn(params, name) ? String(params[name]) : whole) : text;
}

const read = (element, property) => property.includes('-') ? element.getAttribute(property) : element[property];
function write(element, property, value) {
    if (property.includes('-')) element.setAttribute(property, value);
    else element[property] = value;
}

/**
 * Shows text() in element[property] ("textContent", "title", "aria-label"…) and again after a language change, for as
 * long as nothing else has been written there.
 */
export function live(element, property, text) {
    const last = text();
    write(element, property, last);
    let texts = liveTexts.get(element);
    if (!texts) {
        liveTexts.set(element, texts = new Map());
        liveElements.add(new WeakRef(element));
    }
    texts.set(property, { text, last: read(element, property) });
    return element;
}

/** Calls listener after every language change. Returns the function that stops it. */
export function onLocaleChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function setLocale(code) {
    if (!isLocale(code)) return;
    if (globalThis.document) document.documentElement.lang = code;
    if (code === activeLocale) return;
    // What still stands as it was written; React may write its own text over it while the listeners run.
    const current = [];
    for (const reference of liveElements) {
        const element = reference.deref();
        const texts = element && liveTexts.get(element);
        if (!texts) { liveElements.delete(reference); continue; }
        for (const [property, entry] of texts) {
            if (read(element, property) === entry.last) current.push([element, property, entry]);
            else texts.delete(property);
        }
        if (!texts.size) { liveTexts.delete(element); liveElements.delete(reference); }
    }
    activeLocale = code;
    for (const listener of [...listeners]) listener(code);
    for (const [element, property, entry] of current) {
        const now = liveTexts.get(element)?.get(property);
        if (now?.text === entry.text) live(element, property, entry.text);
    }
}
