const test = require('node:test');
const assert = require('node:assert/strict');
const { t, textKey, worded, withLocale, localeFromRequest } = require('./src/utils/locale');
const { buildStaticSystemPrompt } = require('./src/services/ai/chat/prompts.service');
const { buildStatelessPrompt } = require('./src/controllers/ai-chats.controller');

test('each request is answered in its own language, also after it waits', async () => {
    const answer = async code => {
        await new Promise(resolve => setTimeout(resolve, code === 'en' ? 5 : 1));
        return t('common.close');
    };
    const request = code => new Promise((resolve, reject) =>
        localeFromRequest({ get: () => code }, null, () => answer(code).then(resolve, reject)));
    assert.deepEqual(await Promise.all([request('en'), request('tr'), request(undefined), request('constructor')]),
        ['Close', 'Kapat', 'Kapat', 'Kapat']);
    assert.equal(withLocale('en', () => t('common.close')), 'Close');
    assert.equal(t('common.close'), 'Kapat');
});

test('the assistant and a character answer in the chosen language', () => {
    for (const characterName of [null, 'Harry']) {
        const turkish = buildStaticSystemPrompt({ characterName });
        assert.match(turkish, /ANSWER LANGUAGE: .*Turkish/);
        assert.doesNotMatch(turkish, /Answer in English/);
        const english = buildStaticSystemPrompt({ characterName, language: 'en' });
        assert.doesNotMatch(english, /Turkish/);
        assert.match(english, /ANSWER LANGUAGE: .*English/);
    }
    assert.match(buildStatelessPrompt({ mode: 'chat', question: 'Who?' }, null, 'en'), /Answer in English/);
});

test('a text kept for later is worded for whoever reads it', () => {
    const kept = JSON.parse(JSON.stringify(textKey('server.mapIncremental', {
        parts: [textKey('server.booksKept', { count: 1 }), textKey('server.booksReviewed', { count: 2 })], calls: 3
    })));
    assert.equal(withLocale('tr', () => worded(kept)), 'Artımlı güncelleme tamamlandı (1 kitap korundu, 2 kitap incelendi; 3 model çağrısı).');
    assert.equal(withLocale('en', () => worded(kept)), 'The incremental update is done (1 book kept, 2 books reviewed; model calls: 3).');
    assert.equal(worded('Kota doldu.'), 'Kota doldu.');
});
