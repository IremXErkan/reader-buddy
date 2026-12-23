import test from 'node:test';
import assert from 'node:assert/strict';
import { getLocale, live, localeTag, onLocaleChange, setLocale, t, LOCALES } from '../../frontend/src/i18n/index.js';
import { readSettingsCookie, saveDeviceDefaults, saveDeviceLanguage, saveDeviceSettings } from '../../reader-core/reader-device.js';

const flat = (dictionary, prefix = '') => Object.entries(dictionary).flatMap(([key, value]) =>
    typeof value === 'string' ? [[prefix + key, value]] : flat(value, prefix + key + '.'));
const names = text => [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1]).sort().join();

test('English has every Turkish key with the same parameters', () => {
    const turkish = new Map(flat(LOCALES.tr)), english = new Map(flat(LOCALES.en));
    assert.deepEqual([...turkish.keys()].filter(key => !english.has(key)), []);
    for (const [key, text] of english) {
        if (!turkish.has(key)) {
            assert.ok(key.endsWith('One') && turkish.has(key.slice(0, -3)), `${key} is not in tr.js`);
            continue;
        }
        assert.equal(names(text), names(turkish.get(key)), key);
        assert.doesNotMatch(text, /[ğışİĞŞ]/u, key);
    }
});

test('a language change rewrites live texts nothing else has written over, then tells the listeners', () => {
    const kept = {}, replaced = {}, seen = [];
    live(kept, 'textContent', () => t('common.close'));
    live(replaced, 'textContent', () => t('common.save'));
    replaced.textContent = 'x';
    const stop = onLocaleChange(code => {
        seen.push(code, t('common.cancel'));
        kept.textContent = 'React';
    });
    try {
        setLocale('en');
        assert.deepEqual([getLocale(), localeTag(), kept.textContent, replaced.textContent], ['en', 'en-US', 'Close', 'x']);
        assert.deepEqual(seen, ['en', 'Cancel']);
        assert.equal(t('wiki.classifyMissing', { count: 1 }).startsWith('1 book has'), true);
        assert.equal(t('wiki.classifyMissing', { count: 3 }).startsWith('3 books have'), true);
        assert.equal(t('no.such.key'), 'no.such.key');
        setLocale('xx');
        assert.equal(getLocale(), 'en');
    } finally {
        stop();
        setLocale('tr');
    }
    assert.equal(kept.textContent, 'Kapat');
});

test('the language is a device setting: alone it changes nothing else, and device defaults leave it out', () => {
    const jar = {};
    const doc = {
        get cookie() { return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; '); },
        set cookie(line) { const [pair] = line.split(';'); jar[pair.split('=')[0]] = pair.slice(pair.indexOf('=') + 1); }
    };
    const stored = new Map([]);
    const storage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) };
    const libraryOrder = Array.from({ length: 200 }, (_, index) => 'book-with-a-long-id-' + index);
    saveDeviceSettings({ fontSize: '30', libraryOrder }, { doc, storage });
    saveDeviceLanguage('en', { doc, storage });
    assert.deepEqual(readSettingsCookie(undefined, doc), { language: 'en', fontSize: '30' });
    assert.deepEqual(JSON.parse([...stored.values()][0]), libraryOrder);
    saveDeviceDefaults({ fontSize: '30', language: 'en' }, { doc, storage });
    assert.deepEqual(readSettingsCookie('reader_defaults', doc), { fontSize: '30' });
    saveDeviceLanguage('de', { doc, storage });
    assert.equal(readSettingsCookie(undefined, doc).language, undefined);
});
