// Reader settings belong to one browser/device and are stored directly in browser cookies
// (reader_settings / reader_defaults), not in the server database or Firestore. Only the library order is the account's
// (reader-library-cards.js); its copy is here.
// A phone starts at 17 px, a tablet at 20 px, and a desktop at 24 px.

import { t } from '../frontend/src/i18n/index.js';

export const DEVICE_KINDS = ['phone', 'tablet', 'desktop'];
export const kindLabel = kind => DEVICE_KINDS.includes(kind) ? t('device.' + kind) : '';
export const SETTINGS_COOKIE = 'reader_settings';
export const DEFAULTS_COOKIE = 'reader_defaults';

const LIBRARY_ORDER_KEY = 'edgeReaderLibraryOrder';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year
const COOKIE_SAFE_BYTES = 3500;

export const BASE_SETTINGS = Object.freeze({
    bgColor: '#181818',
    containerBg: '#333333',
    textColor: '#cca922',
    fontSize: '24',
    lineHeight: '2.0',
    fontFamily: "'Inter', sans-serif",
    maxWidth: '900',
    sidePadding: '80',
    paragraphSpacing: '1.5',
    readingMode: 'scroll',
    pdfLayout: 'text-right',
    pdfFormat: 'placed',
    textAlign: 'source',
    pdfTextRatio: 0.535,
    pdfSourceRatio: 0.3
});

// Sizes that suit each kind of screen.
const KIND_SETTINGS = {
    desktop: {},
    tablet: { fontSize: '20', lineHeight: '1.8', maxWidth: '800', sidePadding: '40', paragraphSpacing: '1.2' },
    phone: { fontSize: '17', lineHeight: '1.6', maxWidth: '700', sidePadding: '20', paragraphSpacing: '1.0', pdfLayout: 'text-only' }
};

const numeric = (min, max) => value => {
    const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(number) && number >= min && number <= max ? String(value).trim() : undefined;
};
const color = value => typeof value === 'string' && /^#[0-9a-f]{3,8}$/i.test(value) ? value : undefined;
const choice = (...values) => value => values.includes(value) ? value : undefined;
const RULES = {
    bgColor: color, containerBg: color, textColor: color,
    isOriginalTheme: value => typeof value === 'boolean' ? value : undefined,
    fontFamily: value => typeof value === 'string' && value.length <= 120 && !/[;{}<>\\]/.test(value) ? value : undefined,
    fontSize: numeric(8, 96), lineHeight: numeric(0.8, 4), maxWidth: numeric(300, 3000),
    sidePadding: numeric(0, 400), paragraphSpacing: numeric(0, 10),
    readingMode: choice('scroll', 'paged'),
    pdfLayout: choice('text-only', 'text-right', 'text-left', 'original-only'),
    pdfFormat: choice('placed', 'plain'),
    textAlign: choice('source', 'left', 'justify', 'right'),
    pdfTextRatio: value => typeof value === 'number' && value > 0 && value < 1 ? value : undefined,
    pdfSourceRatio: value => typeof value === 'number' && value > 0 && value < 1 ? value : undefined,
    language: choice('tr', 'en'),
    librarySort: choice('recent', 'added', 'title', 'custom'),
    libraryView: choice('covers', 'list', 'series'),
    characterStyle: choice('svg', 'image'),
    characterSound: value => typeof value === 'boolean' ? value : undefined,
    libraryOrder: value => Array.isArray(value) && value.length <= 5000 &&
        value.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) ? value : undefined
};

// Only known settings with sensible values: a stale or tampered cookie can never break the reader.
export function cleanSettings(settings) {
    const clean = {};
    if (!settings || typeof settings !== 'object') return clean;
    for (const [key, rule] of Object.entries(RULES)) {
        const value = rule(settings[key]);
        if (value !== undefined) clean[key] = value;
    }
    return clean;
}

export function settingsSignature(settings) {
    const clean = cleanSettings(settings);
    return JSON.stringify(Object.keys(clean).sort().map(key => [key, clean[key]]));
}

export function kindDefaults(kind) {
    return { ...BASE_SETTINGS, ...(KIND_SETTINGS[kind] || {}) };
}

// --- Cookie persistence ---
export function readSettingsCookie(name = SETTINGS_COOKIE, doc = globalThis.document) {
    const raw = typeof doc?.cookie === 'string' ? doc.cookie : '';
    if (!raw) return {};
    const prefix = name + '=';
    for (const part of raw.split(';')) {
        const trimmed = part.trim();
        if (!trimmed.startsWith(prefix)) continue;
        try {
            const parsed = JSON.parse(decodeURIComponent(trimmed.slice(prefix.length)));
            return cleanSettings(parsed);
        } catch {
            return {};
        }
    }
    return {};
}

export function writeSettingsCookie(name, settings, {
    doc = globalThis.document, location = globalThis.location, storage = globalThis.localStorage, maxAge = COOKIE_MAX_AGE
} = {}) {
    if (!doc) return;
    const clean = cleanSettings(settings);
    let encoded = encodeURIComponent(JSON.stringify(clean));
    if (encoded.length > COOKIE_SAFE_BYTES && clean.libraryOrder) {
        // Very large custom drag orders spill out of the 4 KB cookie into localStorage so visual settings always persist.
        const order = clean.libraryOrder;
        delete clean.libraryOrder;
        encoded = encodeURIComponent(JSON.stringify(clean));
        if (name === SETTINGS_COOKIE) {
            try { storage?.setItem?.(LIBRARY_ORDER_KEY, JSON.stringify(order)); } catch { /* Storage may be disabled. */ }
        }
    } else if (name === SETTINGS_COOKIE) {
        try { storage?.removeItem?.(LIBRARY_ORDER_KEY); } catch { /* Storage may be disabled. */ }
    }
    const secure = location?.protocol === 'https:' ? '; Secure' : '';
    doc.cookie = `${name}=${encoded}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
}

export function clearSettingsCookie(name = SETTINGS_COOKIE, {
    doc = globalThis.document, location = globalThis.location, storage = globalThis.localStorage
} = {}) {
    if (!doc) return;
    const secure = location?.protocol === 'https:' ? '; Secure' : '';
    doc.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    if (name === SETTINGS_COOKIE) {
        try { storage?.removeItem?.(LIBRARY_ORDER_KEY); } catch { /* Storage may be disabled. */ }
    }
}

export function loadDeviceDefaults(kind, { doc = globalThis.document } = {}) {
    return { ...kindDefaults(kind), ...readSettingsCookie(DEFAULTS_COOKIE, doc) };
}

function storedSettings({ doc, storage }) {
    const cookie = readSettingsCookie(SETTINGS_COOKIE, doc);
    if (!cookie.libraryOrder) {
        try {
            const raw = storage?.getItem?.(LIBRARY_ORDER_KEY);
            if (raw) {
                const parsed = cleanSettings({ libraryOrder: JSON.parse(raw) });
                if (parsed.libraryOrder) cookie.libraryOrder = parsed.libraryOrder;
            }
        } catch { /* Storage may be disabled or malformed. */ }
    }
    return cookie;
}

export function loadDeviceSettings(kind, { doc = globalThis.document, storage = globalThis.localStorage } = {}) {
    return { ...loadDeviceDefaults(kind, { doc }), ...storedSettings({ doc, storage }) };
}

export function saveDeviceSettings(settings, options = {}) {
    writeSettingsCookie(SETTINGS_COOKIE, settings, options);
}

/** The interface language, on its own: the reader's other settings stay as they are stored. */
export function saveDeviceLanguage(language, options = {}) {
    const { doc = globalThis.document, storage = globalThis.localStorage } = options;
    saveDeviceSettings({ ...storedSettings({ doc, storage }), language }, options);
}

export function saveDeviceDefaults(settings, options = {}) {
    const clean = cleanSettings(settings);
    delete clean.libraryOrder;
    delete clean.language;
    writeSettingsCookie(DEFAULTS_COOKIE, clean, options);
}

// --- This browser as a device ---
const DEVICE_ID_KEY = 'edgeReaderDeviceId';

export function detectDeviceKind(view = globalThis) {
    const navigator = view.navigator || {};
    const agent = navigator.userAgent || '';
    const media = query => { try { return view.matchMedia(query).matches; } catch { return false; } };
    const width = view.screen?.width || view.innerWidth || 0;
    const height = view.screen?.height || view.innerHeight || 0;
    const shortSide = Math.min(width, height);
    const iPad = /iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);
    if (navigator.userAgentData?.mobile || /Mobi|iPhone|iPod|Windows Phone|Android.+Mobile/i.test(agent)) {
        return shortSide >= 600 ? 'tablet' : 'phone';
    }
    if (iPad || /Android|Tablet|Silk|Kindle|PlayBook/i.test(agent)) return 'tablet';
    // A touch-only screen without a browser hint.
    if (media('(pointer: coarse)') && !media('(any-pointer: fine)')) return shortSide < 600 ? 'phone' : 'tablet';
    return 'desktop';
}

export function deviceLabel(view = globalThis, kind = detectDeviceKind(view)) {
    const navigator = view.navigator || {};
    const agent = navigator.userAgent || '';
    const browser = /Edg(?:e|A|iOS)?\//.test(agent) ? 'Edge' : /OPR\/|Opera/.test(agent) ? 'Opera'
        : /SamsungBrowser/.test(agent) ? 'Samsung Internet' : /Firefox|FxiOS/.test(agent) ? 'Firefox'
            : /Chrome|CriOS|Chromium/.test(agent) ? 'Chrome' : /Safari/.test(agent) ? 'Safari' : '';
    const touchMac = /Macintosh/.test(agent) && navigator.maxTouchPoints > 1;
    const system = /Android/.test(agent) ? 'Android' : /iPad/.test(agent) || touchMac ? 'iPadOS'
        : /iPhone|iPod/.test(agent) ? 'iOS' : /Windows/.test(agent) ? 'Windows' : /CrOS/.test(agent) ? 'ChromeOS'
            : /Mac OS X|Macintosh/.test(agent) ? 'macOS' : /Linux/.test(agent) ? 'Linux' : '';
    return [kindLabel(kind), browser, system].filter(Boolean).join(' · ');
}

/** A device of a saved position ({ kind, label }); its label was written in the language of that device. */
export function deviceName({ kind, label }) {
    const name = kindLabel(kind);
    return name ? [name, ...String(label || '').split(' · ').slice(1)].join(' · ') : label || '';
}

function randomId(view) {
    if (view.crypto?.randomUUID) return view.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    view.crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

// This browser installation's lasting identity (used to tag reading-position syncs).
export function readerDevice(view = globalThis) {
    let id = null;
    try { id = view.localStorage.getItem(DEVICE_ID_KEY); } catch { /* Storage may be disabled. */ }
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id || '')) {
        id = randomId(view);
        try { view.localStorage.setItem(DEVICE_ID_KEY, id); } catch { /* Kept for this page only. */ }
    }
    const kind = detectDeviceKind(view);
    return { id, kind, label: deviceLabel(view, kind) };
}
