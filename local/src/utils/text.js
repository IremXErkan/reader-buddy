'use strict';

const crypto = require('node:crypto');
const { plainWikiText } = require('../../../reader-core/wiki-links.js');

const TURKISH_FOLD = {
    'ğ': 'g', 'Ğ': 'g', 'ü': 'u', 'Ü': 'u', 'ş': 's', 'Ş': 's',
    'ı': 'i', 'İ': 'i', 'ö': 'o', 'Ö': 'o', 'ç': 'c', 'Ç': 'c'
};

function clean(text) {
    return String(text ?? '').replace(/\s+/gu, ' ').trim();
}

function foldTurkish(text) {
    return String(text || '')
        .replace(/[ğĞüÜşŞıİöÖçÇ]/g, ch => TURKISH_FOLD[ch] || ch)
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function slugify(text, maxLen = 44, fallback = 'not') {
    const out = foldTurkish(text || fallback)
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, maxLen);
    return out || fallback;
}

function sha256(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function shortHash(value, length = 8) {
    return sha256(value).slice(0, length);
}

/** Fixes the slips models make when they write long JSON by hand: raw line breaks and unescaped quotes
 *  inside a text, a backslash before an ordinary letter, and a comma before a closing bracket. */
function repairJson(json) {
    let out = '', inText = false;
    for (let i = 0; i < json.length; i++) {
        const char = json[i];
        if (!inText) {
            if (char === ',' && /^\s*[}\]]/u.test(json.slice(i + 1, i + 200))) continue;
            inText = char === '"';
            out += char;
        } else if (char === '\\') {
            const escape = /^\\(?:["\\/bfnrt]|u[0-9a-f]{4})/iu.exec(json.slice(i, i + 6))?.[0];
            out += escape || '\\\\';
            if (escape) i += escape.length - 1;
        } else if (char === '"') {
            // A quote ends the text only where JSON can go on after it.
            const closes = /^\s*(?:$|[:}\]]|,\s*(?:["{[}\]\d-]|true|false|null))/u.test(json.slice(i + 1, i + 200));
            out += closes ? '"' : '\\"';
            inText = !closes;
        } else {
            out += char < ' ' ? JSON.stringify(char).slice(1, -1) : char;
        }
    }
    return out;
}

const holdsEntries = value => Array.isArray(value)
    ? value.some(item => item && typeof item === 'object')
    : !!value && typeof value === 'object' && Object.values(value).some(holdsEntries);

/** Reads what can be read of JSON that does not parse. An unreadable entry of a list is set aside in `broken`
 *  with its place, a forgotten bracket is closed where the next one shows it, and an entry the answer stops in
 *  is left out (`cut`). Nothing is filled in: a value is either there as written or missing. */
function salvageJson(json) {
    const broken = [], open = [], lists = [];
    let at = 0, cut = false, unclosed = false;
    const unreadable = () => { throw new SyntaxError('unreadable'); };
    const space = () => { while (at < json.length && /\s/u.test(json[at])) at++; };
    const skipTo = pattern => {
        pattern.lastIndex = at;
        const found = pattern.exec(json);
        at = found ? found.index + (found[1] || '').length : json.length;
        return !!found;
    };
    function text() {
        const from = at++;
        while (at < json.length && json[at] !== '"') at += json[at] === '\\' ? 2 : 1;
        if (at >= json.length) { cut = true; return undefined; }
        return JSON.parse(json.slice(from, ++at));
    }
    function value() {
        space();
        if (at >= json.length) { cut = true; return undefined; }
        if (json[at] === '{') return object();
        if (json[at] === '[') return array();
        if (json[at] === '"') return text();
        const word = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?![\w.])/iu.exec(json.slice(at, at + 40))?.[0];
        if (!word) unreadable();
        at += word.length;
        return JSON.parse(word.toLowerCase());
    }
    /** An entry behind an extra bracket goes on with the last list that holds entries of its kind. */
    function rejoin() {
        const from = at, known = lists.filter(holdsEntries);
        const item = value();
        if (item === undefined) return;
        const alike = list => Math.max(...list.map(entry => Object.keys(item).filter(key => Object.hasOwn(Object(entry), key)).length));
        const home = known.reduce((best, list) => (alike(list) && alike(list) >= (best ? alike(best) : 0) ? list : best), null);
        if (home) home.push(item);
        else broken.push({ place: '', text: json.slice(from, at) });
    }
    function object() {
        const root = !open.length;
        const out = {}, here = { out, key: '' };
        const whole = () => (cut && !holdsEntries(out) ? undefined : out);
        open.push(here);
        at++;
        try {
            for (;;) {
                space();
                if (at >= json.length) {
                    if (/[}\]]\s*$/u.test(json)) unclosed = true;
                    else cut = true;
                    return whole();
                }
                if (json[at] === ',') { at++; continue; }
                // Closed too early, the answer goes on behind the bracket.
                if (root && '}]'.includes(json[at]) && /[[{]/u.test(json.slice(at))) { at++; continue; }
                if (json[at] === '}') { at++; return out; }
                if (!root && (json[at] === ']' || json[at] === '{')) return out;
                try {
                    if (json[at] === '{') { rejoin(); if (cut) return whole(); continue; }
                    if (json[at] !== '"') unreadable();
                    const key = text();
                    space();
                    if (cut || at >= json.length) { cut = true; return whole(); }
                    // A second "title" means that two entries ran into each other, a name with brackets in it that a quote is missing.
                    if (json[at] !== ':' || Object.hasOwn(out, key) || !/^[\w-]+$/u.test(key)) unreadable();
                    at++;
                    here.key = key;
                    const item = value();
                    if (item !== undefined) out[key] = item;
                    if (cut) return whole();
                } catch (error) {
                    // Inside an entry the whole entry is unreadable; around lists only the one list is.
                    if (open.length > 1 && !holdsEntries(out)) throw error;
                    skipTo(/(,\s*)"\w+"\s*:\s*[[{]/gu);
                }
            }
        } finally { open.pop(); }
    }
    function array() {
        const out = [];
        lists.push(out);
        at++;
        for (;;) {
            space();
            if (at >= json.length) {
                // An answer whose last act was to close a list of entries is over; only brackets are missing.
                if (/\}\s*\][\s\]}]*$/u.test(json)) unclosed = true;
                else cut = true;
                return out;
            }
            if (json[at] === ',') { at++; continue; }
            if (json[at] === ']') { at++; return out; }
            // The list was never closed: its object goes on with the next field.
            if (json[at] === '}' || (holdsEntries(out) && /^"\w+"\s*:/u.test(json.slice(at, at + 60)))) return out;
            const from = at, depth = open.length;
            try {
                const item = value();
                if (item !== undefined) out.push(item);
                if (cut) return out;
            } catch (error) {
                if (json[from] !== '{' && !holdsEntries(out)) throw error;
                open.length = depth;
                if (json[from] !== '{') {
                    at = from + 1;
                    skipTo(/()[{\]]/gu);
                    continue;
                }
                // Searched from its start: an open text may have swallowed the end of this entry and the next one's name.
                at = from;
                cut = !skipTo(/(\})\s*(?:,\s*\{|\])/gu);
                if (cut) return out;
                broken.push({
                    place: open.map(({ out: { title }, key }) => (typeof title === 'string' ? title + ' › ' : '') + key).join(' › '),
                    text: json.slice(from, at)
                });
            }
        }
    }
    let data = null;
    try { data = object() || null; } catch { /* nothing readable */ }
    return { data, broken, cut, unclosed };
}

/** The JSON object inside a model's answer: `data` (null when nothing can be read), the entries that could
 *  not be read (`broken`), whether the answer stops before its end (`cut`) or only lacks closing brackets
 *  (`unclosed`), and `error`, which says what was wrong without quoting the answer. */
function readJsonObject(raw) {
    const text = String(raw || '');
    const from = text.indexOf('{');
    const whole = { broken: [], cut: false, unclosed: false };
    if (from < 0) return { ...whole, data: null, error: text.trim() ? 'no object' : 'empty' };
    const json = text.slice(from, text.lastIndexOf('}') + 1);
    let error;
    try {
        return { ...whole, data: JSON.parse(json) };
    } catch (failure) {
        // The parser's message quotes the answer; only the kind of error and its place are kept.
        const place = /position (\d+)/u.exec(failure.message)?.[1];
        error = `${failure.message.split(/ in JSON|, "|\.\.\./u)[0].slice(0, 60)}${place ? ` at ${place}` : ''} of ${text.length - from}`;
    }
    return { ...salvageJson(repairJson(text.slice(from))), error };
}

function stripWikiMarkup(text) {
    return plainWikiText(clean(text));
}

function stripInternalWrappers(text) {
    let out = String(text || '');
    out = out.replace(/<(reader_context|character_profile|story_now)>[\s\S]*?<\/\1>/giu, '');
    out = out.replace(/^\s*\[(?:Open passage|Reader's question|Reading position|Açık Pasaj|Kullanıcı Sorusu|Güncel Okuma Konumu)[^\]]*\]\s*/gmiu, '');
    return out.trim();
}

/** Build validated `{ type: 'lex' | 'vec', query }` sub-queries for QMD `structuredSearch`.
 * QMD rejects newlines and unmatched double quotes in `lex`, and rejects token-leading negation
 * (`-term`, `-"phrase"`) in `vec`/`hyde` while allowing exclusions in `lex`. */
function buildQmdQueries(rawQuery) {
    const singleLine = clean(rawQuery);
    if (!singleLine) return [];
    const lexQuery = ((singleLine.match(/"/g) || []).length % 2 === 1)
        ? singleLine.replace(/"/g, '').replace(/\s+/gu, ' ').trim()
        : singleLine;
    let vecQuery = lexQuery
        .replace(/(^|\s)-(?:"[^"]*"|[^\s]+)/gu, '$1')
        .replace(/\s+/gu, ' ')
        .trim();
    if (!vecQuery) {
        vecQuery = lexQuery.replace(/(^|\s)-+(?=[\w"\p{L}\p{N}])/gu, '$1').replace(/\s+/gu, ' ').trim();
    }
    vecQuery = vecQuery.replace(/(^|\s)-+(?=[\w"])/g, '$1').replace(/\s+/gu, ' ').trim();
    const queries = [];
    if (lexQuery) queries.push({ type: 'lex', query: lexQuery });
    if (vecQuery) queries.push({ type: 'vec', query: vecQuery });
    return queries;
}

module.exports = {
    TURKISH_FOLD,
    clean,
    foldTurkish,
    slugify,
    sha256,
    shortHash,
    readJsonObject,
    stripWikiMarkup,
    stripInternalWrappers,
    buildQmdQueries
};
