'use strict';
// What the app asks a model outside the chats, kept the way Pi keeps its own conversations: one session file a
// call. A call can be watched while it runs, and opened again later to be asked on in the same conversation.
// A call without a name leaves no file, so nothing of a chat does.

const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');

const MARK = 'reader-call';
const DAY = 24 * 60 * 60 * 1000;
const KEPT_DAYS = 30;
const KEPT_BYTES = 300 * 1024 ** 2;
const LISTED = 300;
const EDGE_BYTES = 8192;
const TELL_EVERY = 150;

const swept = new Map();
// piHome -> session id -> the call now running in it
const running = new Map();
// Session file -> what the call in it is. A file changes only while a call runs in it.
const known = new Map();

const folder = piHome => path.join(piHome, 'sessions', 'reader');
const filesOf = async piHome => (await fs.readdir(folder(piHome)).catch(() => []))
    .filter(name => name.endsWith('.jsonl')).map(name => path.join(folder(piHome), name));
const idOf = file => path.basename(file, '.jsonl').split('_').at(-1);
const fileOf = async (piHome, id) => (await filesOf(piHome)).find(file => idOf(file) === id) || null;
const remove = async file => { await fs.rm(file, { force: true }); known.delete(file); };
// The last line of a file may have broken off with the server.
const linesOf = text => text.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });

// Pi also writes down its system prompt, which is the same in every call.
const SHOWN = ['user', 'assistant', 'toolResult'];
/** A message as the screen shows it. */
function turnOf({ role, content, timestamp, toolName, isError, stopReason, errorMessage }) {
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content || [];
    const words = (type, field) => parts.filter(part => part.type === type).map(part => part[field]).join('\n\n');
    const tools = parts.filter(({ type }) => type === 'toolCall').map(({ name, arguments: input }) => ({ name, input }));
    return {
        role: role === 'toolResult' ? 'tool' : role, at: timestamp, text: words('text', 'text'), thinking: words('thinking', 'thinking'),
        ...(tools.length && { tools }), ...(toolName && { tool: toolName }),
        ...((isError || stopReason === 'error') && { failed: errorMessage || true })
    };
}
const turnsOf = entries => entries.filter(({ type, message }) => type === 'message' && SHOWN.includes(message.role)).map(({ message }) => turnOf(message));

/** What a call is, from the entries before its first message and the one that closes it. */
function factsOf(entries) {
    const head = entries.find(({ type }) => type === 'session');
    const marks = entries.filter(({ customType }) => customType === MARK), last = marks.at(-1);
    return {
        id: head.id, at: Date.parse(last?.timestamp || head.timestamp), label: entries.find(({ type }) => type === 'session_info')?.name || '',
        ...marks[0]?.data,
        // Without a closing entry the call broke off with the server.
        status: 'cut', ...(last?.data.status && last.data)
    };
}

/** The same without reading the conversation, which may be long. */
async function glance(file) {
    if (known.has(file)) return known.get(file);
    const handle = await fs.open(file);
    try {
        const { size } = await handle.stat();
        const read = async at => {
            const { buffer, bytesRead } = await handle.read(Buffer.alloc(EDGE_BYTES), 0, EDGE_BYTES, at);
            return buffer.toString('utf8', 0, bytesRead);
        };
        const head = await read(0), tail = size > EDGE_BYTES ? await read(size - EDGE_BYTES) : '';
        const facts = factsOf([...linesOf(head.slice(0, head.lastIndexOf('\n'))), ...linesOf(tail.slice(tail.indexOf('\n') + 1))]);
        known.set(file, facts);
        return facts;
    } finally { await handle.close(); }
}

/** Opens the session of a call. `about` says what it is for: { provider, model, bookId, key }; with `session` a kept
 *  call goes on instead of a new one. `recall` puts turns into a new one that were spoken elsewhere, its file being gone. */
async function begin(agentPkg, piHome, { label, session, recall = null, ...about }) {
    const name = typeof label === 'string' ? label.replace(/^\[|\]$/gu, '').trim() : '';
    if (!name && !session) {
        const manager = agentPkg.SessionManager.inMemory(piHome);
        recall?.(manager);
        return { id: null, manager, observe() {}, end() {} };
    }
    const file = session && await fileOf(piHome, session);
    if (session && !file) throw Object.assign(new Error('The session is gone.'), { statusCode: 404 });
    const manager = file ? agentPkg.SessionManager.open(file, folder(piHome)) : agentPkg.SessionManager.create(piHome, folder(piHome));
    if (!file) manager.appendSessionInfo(name);
    manager.appendCustomEntry(MARK, file ? { again: true } : { ...about, ...(recall && { rebuilt: true }) });
    if (!file) recall?.(manager);
    const started = Date.now(), usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const entries = [manager.getHeader(), ...manager.getEntries()];
    const call = { ...factsOf(entries), status: 'running', since: started, usage, turns: turnsOf(entries) };
    if (!running.has(piHome)) running.set(piHome, new Map());
    const mine = running.get(piHome);
    mine.set(call.id, call);
    return {
        id: call.id,
        manager,
        observe({ type, message }) {
            if (!SHOWN.includes(message?.role)) return;
            if (type === 'message_start') call.turns.push(turnOf(message));
            else if (type === 'message_update' || type === 'message_end') call.turns[call.turns.length - 1] = turnOf(message);
            if (type !== 'message_end' || message.role !== 'assistant') return;
            for (const key of Object.keys(usage)) usage[key] += Number(message.usage?.[key]) || 0;
        },
        /** The last entry of the file says how the call ended. */
        end({ error: failure = null, stopped = false } = {}) {
            const end = {
                status: stopped ? 'stopped' : failure ? 'failed' : 'done', ms: Date.now() - started, usage,
                ...(failure && !stopped ? { error: String(failure.message || failure).slice(0, 300) } : {})
            };
            try { manager.appendCustomEntry(MARK, end); }
            catch (problem) { console.warn('[pi-sessions]', problem.message); }
            Object.assign(call, end, { at: Date.now() });
            known.delete(manager.getSessionFile());
            mine.delete(call.id);
        }
    };
}

/** A call that no session of Pi makes, such as a drawing. `work(turn)` makes it: `turn(prompt, ask)` writes one exchange
 *  down and gives back what `ask()` gives, of which `text` is what the model said and `usage` what it took. */
async function record(agentPkg, piHome, { signal, ...about }, work) {
    const call = await begin(agentPkg, piHome, { ...about, tools: false });
    const say = (role, text, rest = {}) => {
        const message = { role, content: [{ type: 'text', text }], timestamp: Date.now(), ...rest };
        call.manager.appendMessage(message);
        for (const type of ['message_start', 'message_end']) call.observe({ type, message });
    };
    let failure = null;
    try {
        return await work(async (prompt, ask) => {
            say('user', prompt);
            const answer = await ask();
            const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...answer.usage };
            say('assistant', answer.text, { api: about.provider, provider: about.provider, model: about.model, usage, stopReason: 'stop' });
            return answer;
        });
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        call.end({ error: failure, stopped: !!(failure && signal?.aborted) });
    }
}

const shown = ({ turns, since, ...facts }) => (facts.status === 'running' ? { ...facts, ms: Date.now() - since } : facts);

/** The calls of an account that spoke last, the running ones first. */
async function list(piHome) {
    const mine = running.get(piHome) || new Map();
    const live = [...mine.values()].sort((a, b) => b.since - a.since).map(shown);
    const kept = [];
    for (const file of await filesOf(piHome)) {
        const facts = !mine.has(idOf(file)) && await glance(file).catch(() => null);
        if (facts) kept.push(facts);
    }
    return [...live, ...kept.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))].slice(0, LISTED);
}

/** The call in a session, with everything said in it. */
async function open(piHome, id) {
    const live = running.get(piHome)?.get(id);
    if (live) return live;
    const file = await fileOf(piHome, id);
    if (!file) return null;
    const entries = linesOf(await fs.readFile(file, 'utf8'));
    return { ...factsOf(entries), turns: turnsOf(entries) };
}

/** Tells what has been said in a call and, while it runs, what is being said: { call }, then { turn, is } for a turn
 *  that is new or has changed and { turn, add } for what was added to it, and { call } again at the end. */
async function follow(call, tell, signal) {
    const told = [];
    tell({ call: shown(call) });
    for (;;) {
        const over = call.status !== 'running';
        for (let i = Math.max(0, told.length - 1); i < call.turns.length; i++) {
            const turn = call.turns[i], before = told[i];
            if (turn === before) continue;
            const { text, thinking } = turn;
            const grows = before && text.startsWith(before.text) && thinking.startsWith(before.thinking)
                && isDeepStrictEqual({ ...turn, text: '', thinking: '' }, { ...before, text: '', thinking: '' });
            tell(grows ? { turn: i, add: { text: text.slice(before.text.length), thinking: thinking.slice(before.thinking.length) } } : { turn: i, is: turn });
            told[i] = turn;
        }
        if (over) return tell({ call: shown(call) });
        await pause(TELL_EVERY, null, { signal });
    }
}

/** A book takes the calls about it along. */
async function forgetBook(piHome, bookId) {
    for (const file of await filesOf(piHome)) {
        const facts = await glance(file).catch(() => null);
        if (facts?.bookId === bookId) await remove(file);
    }
}

/** Removes what was last used more than 30 days ago, and the oldest ones beyond 300 MB; once a day for each account. */
async function sweep(piHome, now = Date.now()) {
    if (now - (swept.get(piHome) || 0) < DAY) return;
    swept.set(piHome, now);
    const files = await Promise.all((await filesOf(piHome)).map(async file => ({ file, stat: await fs.stat(file).catch(() => null) })));
    let bytes = 0;
    for (const { file, stat } of files.filter(({ stat }) => stat).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)) {
        bytes += stat.size;
        if (now - stat.mtimeMs > KEPT_DAYS * DAY || bytes > KEPT_BYTES) await remove(file);
    }
}

module.exports = { MARK, folder, begin, record, list, open, follow, forgetBook, sweep };
