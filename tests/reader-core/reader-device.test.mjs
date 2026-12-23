import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SETTINGS_COOKIE, DEFAULTS_COOKIE, cleanSettings, kindDefaults, detectDeviceKind, deviceLabel,
    readSettingsCookie, writeSettingsCookie, clearSettingsCookie, loadDeviceSettings, saveDeviceSettings,
    loadDeviceDefaults, saveDeviceDefaults
} from '../../reader-core/reader-device.js';

function fakeCookieDoc() {
    const jar = new Map();
    const writes = [];
    return {
        writes,
        get cookie() {
            return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        },
        set cookie(header) {
            writes.push(header);
            const [pair, ...attrs] = String(header).split(';').map(part => part.trim());
            const eq = pair.indexOf('=');
            const name = pair.slice(0, eq);
            const value = pair.slice(eq + 1);
            const maxAge = attrs.find(attr => /^Max-Age=/i.test(attr));
            if (maxAge && Number(maxAge.split('=')[1]) <= 0) jar.delete(name);
            else jar.set(name, value);
        }
    };
}

function memoryStorage() {
    const data = new Map();
    return {
        data,
        getItem: key => data.has(key) ? data.get(key) : null,
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: key => data.delete(key)
    };
}

test('settings from a cookie are reduced to known, sensible values', () => {
    assert.deepEqual(cleanSettings({ fontSize: '17', lineHeight: 1.6, maxWidth: '99999', bgColor: 'red', fontFamily: "'Lora', serif",
        readingMode: 'paged', pdfTextRatio: 0.4, isOriginalTheme: true, extra: 'x', textColor: '#abcdef' }), {
        textColor: '#abcdef', isOriginalTheme: true, fontFamily: "'Lora', serif", fontSize: '17', lineHeight: '1.6',
        readingMode: 'paged', pdfTextRatio: 0.4 });
    assert.deepEqual(cleanSettings({ fontFamily: 'x; } body { display: none' }), {});
    assert.equal(cleanSettings({ pdfLayout: 'original-only' }).pdfLayout, 'original-only');
});

test('each kind of device starts from its own sizes: 17 px on a phone, 24 px on a desktop', () => {
    assert.equal(kindDefaults('phone').fontSize, '17');
    assert.equal(kindDefaults('tablet').fontSize, '20');
    assert.equal(kindDefaults('desktop').fontSize, '24');
    assert.equal(kindDefaults('phone').pdfLayout, 'text-only');
});

test('reader settings and device defaults persist in browser cookies with Secure on HTTPS', () => {
    const doc = fakeCookieDoc();
    const storage = memoryStorage();
    saveDeviceSettings({ bgColor: '#112233', textColor: '#fedcba', fontFamily: "'Lora', serif", fontSize: '21', extra: 'drop' },
        { doc, storage, location: { protocol: 'https:' } });
    assert.match(doc.writes.at(-1), /^reader_settings=.*; Path=\/; Max-Age=31536000; SameSite=Lax; Secure$/);
    const loaded = loadDeviceSettings('phone', { doc, storage });
    assert.equal(loaded.bgColor, '#112233');
    assert.equal(loaded.textColor, '#fedcba');
    assert.equal(loaded.fontFamily, "'Lora', serif");
    assert.equal(loaded.fontSize, '21');
    assert.equal(loaded.lineHeight, '1.6', 'Unset properties fall back to the device kind defaults');
    assert.equal(loaded.extra, undefined);

    saveDeviceDefaults({ fontSize: '19', textColor: '#abcdef' }, { doc, storage, location: { protocol: 'http:' } });
    assert.doesNotMatch(doc.writes.at(-1), /Secure/);
    assert.equal(readSettingsCookie(DEFAULTS_COOKIE, doc).fontSize, '19');
    clearSettingsCookie(SETTINGS_COOKIE, { doc, storage, location: { protocol: 'http:' } });
    assert.equal(loadDeviceDefaults('phone', { doc }).fontSize, '19');
    assert.equal(loadDeviceSettings('phone', { doc, storage }).fontSize, '19');
});

test('oversized libraryOrder spills out of the 4 KB cookie while keeping visual preferences in the cookie', () => {
    const doc = fakeCookieDoc();
    const storage = memoryStorage();
    const bigOrder = Array.from({ length: 300 }, (_, i) => `book_1790000000000_${String(i).padStart(4, '0')}`);
    saveDeviceSettings({ bgColor: '#000000', fontSize: '26', librarySort: 'custom', libraryOrder: bigOrder }, { doc, storage });
    assert.equal(readSettingsCookie(SETTINGS_COOKIE, doc).bgColor, '#000000');
    assert.equal(readSettingsCookie(SETTINGS_COOKIE, doc).libraryOrder, undefined);
    const loaded = loadDeviceSettings('desktop', { doc, storage });
    assert.equal(loaded.bgColor, '#000000');
    assert.equal(loaded.libraryOrder.length, 300);
});

function view({ agent, width, height, coarse = false, fine = true, mobile, touchPoints = 0 }) {
    return {
        navigator: { userAgent: agent, maxTouchPoints: touchPoints, userAgentData: mobile === undefined ? undefined : { mobile } },
        screen: { width, height }, innerWidth: width, innerHeight: height,
        matchMedia: query => ({ matches: query === '(pointer: coarse)' ? coarse : query === '(any-pointer: fine)' ? fine : false })
    };
}

test('device kinds come from the browser and the screen, not the current window size', () => {
    const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
    const tablet = 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0';
    assert.equal(detectDeviceKind(view({ agent: android, width: 412, height: 915, coarse: true, fine: false, mobile: true })), 'phone');
    assert.equal(detectDeviceKind(view({ agent: tablet, width: 800, height: 1280, coarse: true, fine: false, mobile: false })), 'tablet');
    assert.equal(detectDeviceKind(view({ agent: ipad, width: 820, height: 1180, touchPoints: 5 })), 'tablet');
    assert.equal(detectDeviceKind(view({ agent: windows, width: 1920, height: 1080 })), 'desktop');
    assert.equal(detectDeviceKind(view({ agent: windows, width: 600, height: 900 })), 'desktop', 'A narrow desktop window stays a desktop');
    assert.equal(deviceLabel(view({ agent: android, width: 412, height: 915, mobile: true }), 'phone'), 'Telefon · Chrome · Android');
    assert.equal(deviceLabel(view({ agent: windows, width: 1920, height: 1080 }), 'desktop'), 'Bilgisayar · Edge · Windows');
});
