'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const express = require('express');
const sessions = require('./src/services/ai/providers/pi-sessions.service');
const { userAiPaths } = require('./src/services/ai/registry.service');
const { registerAiRoutes } = require('./src/routes/ai.routes');
const pi = require('./src/services/ai/providers/pi-runtime.service');
const { createPortraits } = require('./src/services/ai/characters/portrait.service');
const { scriptedPi } = require('../tests/helpers/scripted-pi.cjs');

async function harness(t, responses, options = {}) {
    const piHome = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-sessions-'));
    const { agentPkg, driver } = await scriptedPi(responses);
    const runner = driver.createPromptRunner('gpt', piHome, options);
    t.after(async () => {
        await runner.dispose();
        await fs.rm(piHome, { recursive: true, force: true, maxRetries: 5 });
    });
    const files = async () => (await fs.readdir(sessions.folder(piHome)).catch(() => [])).sort().map(name => path.join(sessions.folder(piHome), name));
    /** The conversation of a file as Pi opens it again. */
    const opened = file => {
        const manager = agentPkg.SessionManager.open(file);
        return {
            name: manager.getSessionName(),
            said: manager.buildSessionContext().messages.filter(({ role }) => ['user', 'assistant'].includes(role))
                .map(({ role, content }) => [role, typeof content === 'string' ? content : content.map(({ text }) => text).join('')]),
            marks: manager.getEntries().filter(({ customType }) => customType === sessions.MARK).map(({ data }) => data)
        };
    };
    return { runner, piHome, files, opened };
}

test('a named call is kept as a session file Pi opens again, with what it was for and how it ended', async t => {
    const { runner, files, opened } = await harness(t, ['first answer', 'the rest', 'nobody keeps this']);
    let asked = 0;
    await runner.run({ prompt: 'Read this', label: '[Book · C1–C2]', bookId: 'book_a', followUp: () => (asked++ ? null : 'Go on') });
    await runner.run({ prompt: 'A chat asks without a name' });
    const [file, ...others] = await files();
    assert.equal(others.length, 0);
    const { name, said, marks: [about, end] } = opened(file);
    assert.equal(name, 'Book · C1–C2');
    assert.deepEqual(said, [['user', 'Read this'], ['assistant', 'first answer'], ['user', 'Go on'], ['assistant', 'the rest']]);
    assert.deepEqual(about, { bookId: 'book_a', provider: 'gpt', model: 'small', tools: false });
    assert.equal(end.status, 'done');
    assert.ok(end.usage.output > 0 && end.ms >= 0);
});

test('a call that fails or is stopped says so, and one without an end broke off', async t => {
    const controller = new AbortController();
    const { runner, piHome, files } = await harness(t, [
        ai => ai.fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'no such luck' }),
        ai => () => { controller.abort(); return ai.fauxAssistantMessage('too late'); },
        'x'.repeat(20000)
    ]);
    await assert.rejects(runner.run({ prompt: 'One', label: 'One' }));
    await assert.rejects(runner.run({ prompt: 'Two', label: 'Two', signal: controller.signal }));
    await runner.run({ prompt: 'Three', label: 'Three' });
    const last = (await files()).at(-1), lines = (await fs.readFile(last, 'utf8')).trimEnd().split('\n');
    const copy = path.join(sessions.folder(piHome), path.basename(last).replace(/_.*/u, '_cut.jsonl'));
    await fs.writeFile(copy, lines.slice(0, -1).join('\n').replace(/"id":"[^"]+"/u, '"id":"cut"') + '\n{"type":"cust');
    assert.deepEqual((await sessions.list(piHome)).map(({ label, status, error }) => [label, status, !!error]).sort(),
        [['One', 'failed', true], ['Three', 'cut', false], ['Three', 'done', false], ['Two', 'stopped', false]]);
});

test('a drawing is kept like any other call, whichever way it is made, and can be asked on', async t => {
    const { runner, piHome, files, opened } = await harness(t, ['Because the book says so.']);
    const agyHome = path.join(piHome, 'antigravity'), session = path.join(agyHome, '.gemini', 'antigravity-cli', 'brain', 's1');
    let update, refuses = false;
    const portraits = createPortraits({ createClient: () => ({
        setPermissionHandler() {}, onSessionUpdate: handler => { update = handler; },
        start: async () => {}, newSession: async () => ({ sessionId: 's1' }), closeSession: async () => {}, stop: async () => {},
        async prompt() {
            await fs.mkdir(session, { recursive: true });
            await fs.writeFile(path.join(session, 'a.png'), 'png');
            const text = refuses ? 'I cannot.' : `A tall woman.\n![a](${pathToFileURL(path.join(session, 'a.png'))})`;
            update({ update: { sessionUpdate: 'agent_message_chunk', content: { text } } });
        }
    }) });
    const draw = () => pi.recordCall(piHome, { label: 'Edda · Picture', provider: 'gemini', model: 'small', bookId: 'book_a' },
        turn => portraits.picture({ prompt: 'Draw Edda', agyHome, turn }));
    assert.equal(String(await draw()), 'png');
    const [file] = await files(), { name, said, marks } = opened(file);
    assert.equal(name, 'Edda · Picture');
    assert.equal(said[0][0], 'user');
    assert.match(said[0][1], /Draw Edda$/);
    assert.deepEqual(said[1], ['assistant', 'A tall woman.'], 'without the path of a file that is gone');
    assert.deepEqual(marks.map(({ bookId, status }) => bookId || status), ['book_a', 'done']);

    refuses = true;
    await assert.rejects(draw(), { statusCode: 502 });
    const { agentPkg } = await pi.loadPi();
    const sent = [];
    const runtime = {
        settleCredentialWrites: async () => {},
        async complete(_model, { messages }, { onProviderStreamEvent }) {
            sent.push(messages[0].content.map(({ type, data }) => data || type));
            onProviderStreamEvent({ type: 'response.output_item.done', item: { type: 'image_generation_call', result: Buffer.from('webp').toString('base64') } });
            return { content: [], stopReason: 'stop', usage: { input: 40, output: 7 } };
        }
    };
    const drawn = await pi.drawPicture('gpt', piHome, { prompt: 'Draw Tom', label: 'Tom · Picture', bookId: 'book_b', prepareRuntime: async () => ({ agentPkg, runtime, modelObj: {}, chosen: { id: 'small' } }) });
    assert.equal(String(drawn), 'webp');
    const calls = await sessions.list(piHome), tom = calls.find(({ label }) => label.startsWith('Tom'));
    assert.deepEqual(calls.map(({ label, status }) => [label.split(' ')[0], status]).sort(), [['Edda', 'done'], ['Edda', 'failed'], ['Tom', 'done']]);
    assert.deepEqual([tom.provider, tom.bookId, tom.usage.input, tom.usage.output], ['gpt', 'book_b', 40, 7]);
    await pi.drawPictures('gpt', piHome, { label: 'Tom', prepareRuntime: async () => ({ agentPkg, runtime, modelObj: {}, chosen: { id: 'small' } }) }, async draw => {
        const { picture } = await draw('Draw Tom');
        await draw('Open the mouth', { reference: picture });
    });
    assert.deepEqual(sent.slice(1), [['text'], ['text', Buffer.from('webp').toString('base64')]]);
    assert.equal(await runner.run({ prompt: 'Why?', session: tom.id }), 'Because the book says so.');
});

test('the turns of one continuous session share a file', async t => {
    const { runner, files, opened } = await harness(t, ['one', 'two'], { singleSession: true, nativeCompaction: true });
    await runner.run({ prompt: 'First stretch', summaryLabel: '[Book · C1]' });
    await runner.run({ prompt: 'Second stretch', summaryLabel: '[Book · C2]' });
    await runner.dispose();
    const [file, ...others] = await files();
    assert.equal(others.length, 0);
    const { name, said, marks } = opened(file);
    assert.equal(name, 'Book · C1');
    assert.deepEqual(said.map(([, text]) => text), ['First stretch', 'one', 'Second stretch', 'two']);
    assert.equal(marks.at(-1).status, 'done');
});

test('a deleted book takes its calls along, and calls older than thirty days go', async t => {
    const { runner, piHome, files } = await harness(t, ['a', 'b', 'c']);
    for (const bookId of ['book_a', 'book_b', 'book_c']) await runner.run({ prompt: 'x', label: bookId, bookId });
    const labels = async () => (await sessions.list(piHome)).map(({ label }) => label);
    assert.deepEqual(await labels(), ['book_c', 'book_b', 'book_a']);
    await sessions.forgetBook(piHome, 'book_a');
    assert.deepEqual(await labels(), ['book_c', 'book_b']);
    const then = new Date(Date.now() - 31 * 86400000);
    await fs.utimes((await files())[0], then, then);
    await sessions.sweep(piHome, Date.now() + 86400000);
    assert.deepEqual(await labels(), ['book_c']);
});

test('a call is watched while it runs, asked on in the same conversation, and seen by its own account only', async t => {
    const DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-calls-'));
    const answer = 'Harry finds the lamp. '.repeat(30).trim(), seen = [];
    const { driver } = await scriptedPi([
        ai => ai.fauxAssistantMessage([ai.fauxThinking('Who is in it?'), ai.fauxText(answer)]),
        ai => context => { seen.push(...context.messages.map(({ role }) => role).filter(role => role !== 'system')); return ai.fauxAssistantMessage('I overlooked him.'); }
    ], { tokensPerSecond: 250 });
    const app = express();
    app.use(express.json());
    const ai = registerAiRoutes(app, {
        DATA_DIR, canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: req.get('X-Test-Account') }; next(); },
        sendError(res, error) { res.status(error.statusCode || 500).json({ error: error.message }); }
    }, driver);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const runner = driver.createPromptRunner('gpt', userAiPaths(DATA_DIR, 'anna').piHome, {});
    t.after(async () => {
        await runner.dispose();
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fs.rm(DATA_DIR, { recursive: true, force: true, maxRetries: 5 });
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = (account, at, body) => fetch(base + '/api/ai/calls' + at, {
        method: body ? 'POST' : 'GET', headers: { 'X-Reader-AI': '1', 'X-Test-Account': account, 'Content-Type': 'application/json', Origin: base },
        ...(body && { body: JSON.stringify(body) })
    });
    /** The turns as a screen puts them together from the lines of the answer. */
    async function watched(id) {
        const lines = (await (await request('anna', '/' + id)).text()).trim().split('\n').map(line => JSON.parse(line)), turns = [];
        for (const { turn, is, add } of lines) {
            if (is) turns[turn] = { ...is };
            else if (add) for (const part of ['text', 'thinking']) turns[turn][part] += add[part];
        }
        return { turns: turns.map(({ role, text, thinking }) => [role, text, thinking]), pieces: lines.filter(({ add }) => add).length, calls: lines.flatMap(({ call }) => call || []) };
    }

    const begun = Promise.withResolvers();
    const running = runner.run({ prompt: 'Read this', label: '[Book · C1]', bookId: 'book_a', emit: ({ call }) => call && begun.resolve(call) });
    const id = await begun.promise;
    const [row] = (await (await request('anna', '')).json()).calls;
    assert.deepEqual([row.id, row.label, row.status, row.model, 'turns' in row], [id, 'Book · C1', 'running', 'small', false]);
    assert.equal((await request('anna', `/${id}/ask`, { text: 'Too early?' })).status, 409);

    const live = await watched(id);
    await running;
    assert.deepEqual(live.turns, [['user', 'Read this', ''], ['assistant', answer, 'Who is in it?']]);
    assert.ok(live.pieces > 2, 'it arrives while it is being written');
    assert.deepEqual([live.calls[0].status, live.calls.at(-1).status], ['running', 'done']);

    assert.deepEqual((await (await request('bert', '')).json()).calls, []);
    assert.equal((await request('bert', '/' + id)).status, 404);
    assert.equal((await request('bert', `/${id}/ask`, { text: 'Why?' })).status, 404);

    assert.equal((await request('anna', `/${id}/ask`, { text: ' ' })).status, 400);
    assert.equal((await request('anna', `/${id}/ask`, { text: 'Why did you leave Voldemort out?' })).status, 202);
    const after = await watched(id);
    assert.deepEqual(after.turns.slice(2), [['user', 'Why did you leave Voldemort out?', ''], ['assistant', 'I overlooked him.', '']]);
    assert.deepEqual(seen, ['user', 'assistant', 'user'], 'the model has the whole conversation before it');
    assert.equal((await (await request('anna', '')).json()).calls.length, 1);
});
