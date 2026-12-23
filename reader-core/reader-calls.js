// What the app asks a model in the background: the calls as a list, and one of them like a terminal, with the answer
// running in while the model writes it. A finished call can be asked on in its own conversation.

import { live, localeTag, onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { button, node } from './wiki-page.js';

const LIST_EVERY = 4000;
/** Of a longer question or tool result only the beginning shows. */
const SHORT = 600;
const TOKENS = /"((?:[^"\\]|\\.)*)(?:"|\\?$)|[{}[\]:,]|[^\s"{}[\]:,]+/gsu;

/** A string of a JSON answer as it reads; its end may still be missing. */
function decoded(inner) {
    const safe = inner.replace(/\\u[\da-f]{0,3}$/iu, '').replace(/\p{Cc}/gu, char => JSON.stringify(char).slice(1, -1));
    try { return JSON.parse(`"${safe}"`); }
    catch { return inner; }
}
const plainLines = text => text.split('\n').map(line => {
    const [tag] = /^@\w+/u.exec(line) || [];
    return { depth: 0, ...(tag && { key: tag }), text: tag ? line.slice(tag.length).trimStart() : line };
});

/** An answer as lines { depth, item, key, text }: JSON as an outline, also while only its beginning is there, anything
 *  else as it stands. `item` marks the first line of an entry in a list. */
export function answerLines(text) {
    const lead = /^\s*(?:```\w*\s*)?(?=[{[])/u.exec(text);
    if (!lead) return plainLines(text);
    const lines = [], open = [];
    let key = null, item = false, rest = '';
    TOKENS.lastIndex = lead[0].length;
    for (let match; (match = TOKENS.exec(text));) {
        const [token, inner] = match, inside = open.at(-1);
        if (token === '{' || token === '[') {
            const list = token === '[', line = key === null ? null : { depth: inside.depth, item, key, text: '' };
            if (line) lines.push(line);
            open.push({ list, line, depth: inside ? inside.depth + (line ? 1 : 0) : Number(list) });
            item = !line && !!inside?.list;
            key = null;
        } else if (token === '}' || token === ']') {
            open.pop();
            key = null;
            item = false;
            if (!open.length) { rest = text.slice(TOKENS.lastIndex); break; }
        } else if (token === ',') key = null;
        else if (token !== ':') {
            const value = inner === undefined ? token : decoded(inner);
            if (!inside.list && key === null) { key = value; continue; }
            // Plain values of a list stand together behind its name.
            if (inside.list && inside.line) inside.line.text += (inside.line.text && ', ') + value;
            else lines.push(inside.list ? { depth: inside.depth, item: true, text: value } : { depth: inside.depth, item, key, text: value });
            key = null;
            item = false;
        }
    }
    rest = rest.replace(/^\s*```/u, '').trim();
    return rest ? [...lines, ...plainLines(rest)] : lines;
}

const number = value => new Intl.NumberFormat(localeTag()).format(value);
const clock = (at, exact) => new Intl.DateTimeFormat(localeTag(), {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(exact && { second: '2-digit' })
}).format(at);
const duration = ms => {
    const seconds = Math.max(0, Math.round(ms / 1000));
    return seconds < 60 ? t('calls.seconds', { s: seconds }) : t('calls.minutes', { m: Math.floor(seconds / 60), s: seconds % 60 });
};
function dayOf(at) {
    const midnight = value => new Date(value).setHours(0, 0, 0, 0), days = Math.round((midnight(Date.now()) - midnight(at)) / 86400000);
    if (days < 2) return t(days < 1 ? 'calls.today' : 'calls.yesterday');
    return new Intl.DateTimeFormat(localeTag(), { day: 'numeric', month: 'long' }).format(at);
}
/** "Harry Potter … · Okuma 2/3": what is asked, and of which book. */
function nameOf({ label }) {
    const at = label.lastIndexOf(' · ');
    return at < 0 ? { name: label, book: '' } : { name: label.slice(at + 3), book: label.slice(0, at) };
}
// The clocks of server and browser may differ, so a running call counts from when it was heard of.
const heard = call => (call.status === 'running' ? { ...call, began: Date.now() - call.ms } : call);
const took = call => duration(call.status === 'running' ? Date.now() - call.began : call.ms);

export function createReaderCalls({ service }) {
    const el = id => document.getElementById('calls-' + id);
    const view = el('view'), list = el('list'), filter = el('filter'), note = el('note');
    const output = el('output'), log = el('log'), end = el('end'), toEnd = el('to-end');
    const form = el('form'), question = el('question'), send = el('send'), formNote = el('form-note');
    let session = null, timer = null, ticking = null, loaded = false;
    let calls = [], problem = '', drawn = '';
    // The call on the right, the turns of it that stand there, and the request that brings what is being said.
    let watched = null, turns = [], watching = null, lost = false, asking = false, askProblem = '';
    // Whether the end stays in view, and whether the next call follows by itself once this one is over.
    let atEnd = true, goesOn = false;
    const rows = new Map();
    const running = call => call?.status === 'running';

    // --- The list ---
    function row(call) {
        let entry = rows.get(call.id);
        if (!entry) {
            const root = button('', () => choose(call.id), 'call-row');
            entry = { root, name: node('span', '', 'call-name'), when: node('span', '', 'call-when'), book: node('span', '', 'call-book'), state: node('span', '', 'call-state') };
            root.append(entry.name, entry.when, entry.book, entry.state);
            rows.set(call.id, entry);
        }
        const { name, book } = nameOf(call);
        entry.name.textContent = name;
        entry.when.textContent = running(call) ? '' : clock(call.at);
        entry.book.textContent = book || call.modelName;
        entry.root.title = [book, name, call.modelName].filter(Boolean).join(' · ');
        entry.state.textContent = ['running', 'done'].includes(call.status) ? took(call) : t('calls.' + call.status);
        entry.state.dataset.status = call.status;
        if (call.id === watched?.id) entry.root.setAttribute('aria-current', 'true');
        else entry.root.removeAttribute('aria-current');
        return entry.root;
    }
    function drawList() {
        const words = filter.value.toLocaleLowerCase(localeTag()).split(/\s+/u).filter(Boolean);
        const wanted = calls.filter(call => {
            const text = `${call.label} ${call.modelName}`.toLocaleLowerCase(localeTag());
            return words.every(word => text.includes(word));
        });
        const days = Map.groupBy(wanted, call => (running(call) ? t('calls.running') : dayOf(call.at)));
        // Moving the rows would take the focus from the one it is on, so they are only filled again while they stand as they did.
        const order = JSON.stringify([...days].map(([day, of]) => [day, of.map(({ id }) => id)]));
        for (const call of wanted) row(call);
        if (order !== drawn) {
            const focused = [...rows.values()].find(({ root }) => root === document.activeElement);
            list.replaceChildren(...[...days].map(([day, of]) => {
                const part = node('section'), items = node('ul');
                items.append(...of.map(call => { const item = node('li'); item.append(row(call)); return item; }));
                part.append(node('h2', day, 'calls-day'), items);
                return part;
            }));
            drawn = order;
            focused?.root.focus();
        }
        for (const id of rows.keys()) if (!calls.some(call => call.id === id)) rows.delete(id);
        note.textContent = problem || (!loaded ? '' : !calls.length ? t('calls.empty') : !wanted.length ? t('calls.noMatch') : '');
        note.classList.toggle('is-failed', !!problem);
        filter.hidden = !calls.length;
        view.classList.toggle('has-calls', !!calls.length);
    }
    async function refresh() {
        clearTimeout(timer);
        const { signal } = session;
        try {
            const found = await service.list();
            if (signal.aborted) return;
            calls = found.map(heard);
            loaded = true;
            problem = '';
        } catch (error) {
            if (signal.aborted) return;
            problem = error.message;
        }
        if (!document.hidden) timer = setTimeout(refresh, LIST_EVERY);
        const next = calls.find(running);
        if (!watched) {
            // The address may name a call; else the newest one opens where the list stays beside it.
            const named = new URLSearchParams(location.search).get('id');
            const first = calls.find(({ id }) => id === named) || (matchMedia('(min-width: 821px)').matches && calls[0]);
            if (first) choose(first.id);
        } else if (goesOn && !running(watched) && next && atEnd && !question.value && document.activeElement !== question) choose(next.id);
        drawList();
    }

    // --- The call on the right ---
    function fillLines(root, held, lines) {
        lines.forEach((line, i) => {
            const before = held[i];
            if (before && before.depth === line.depth && before.key === line.key && before.item === line.item) {
                if (before.text !== line.text) before.words.data = before.text = line.text;
                return;
            }
            const element = node('div', '', 'call-line'), words = document.createTextNode(line.text);
            element.style.setProperty('--depth', line.depth);
            element.classList.toggle('is-item', !!line.item);
            if (line.key !== undefined) element.append(node('span', line.key, 'call-key'), ' ');
            element.append(words);
            if (before) before.element.replaceWith(element);
            else root.append(element);
            held[i] = { ...line, words, element };
        });
        for (const { element } of held.splice(lines.length)) element.remove();
    }
    function createTurn() {
        const root = node('article', '', 'call-turn'), time = node('time'), said = node('div', '', 'call-said');
        const who = node('span', '', 'call-who'), thinking = node('div', '', 'call-thinking'), text = node('div', '', 'call-text');
        const more = button('', () => { shown.whole = !shown.whole; fillTurn(shown, shown.turn); }, 'call-more'), tools = node('div', '', 'call-tools');
        said.append(who, thinking, text, more, tools);
        root.append(time, said);
        log.insertBefore(root, end);
        const shown = { root, time, who, thinking, text, more, tools, lines: [], whole: false, turn: null };
        return shown;
    }
    function fillTurn(shown, turn) {
        shown.turn = turn;
        const answer = turn.role === 'assistant', long = !answer && turn.text.length > SHORT * 1.5;
        shown.root.dataset.role = turn.role;
        shown.time.textContent = turn.at ? clock(turn.at, true) : '';
        shown.who.textContent = answer ? watched.modelName : turn.role === 'tool' ? turn.tool : t('calls.question');
        shown.thinking.textContent = turn.thinking.trim();
        const text = long && !shown.whole ? turn.text.slice(0, SHORT).trimEnd() + '…' : turn.text;
        fillLines(shown.text, shown.lines, answer ? answerLines(text) : [{ depth: 0, text }]);
        shown.more.hidden = !long;
        if (long) shown.more.textContent = shown.whole ? t('calls.showLess') : t('calls.showAll', { count: number(turn.text.length) });
        shown.tools.replaceChildren(...(turn.tools || []).map(({ name, input }) => {
            const line = node('div', '', 'call-line');
            line.append(node('span', name, 'call-key'), ' ' + Object.entries(input || {})
                .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(', '));
            return line;
        }), ...(turn.failed ? [node('div', turn.failed === true ? t('calls.failed') : turn.failed, 'is-failed')] : []));
    }
    /** The line under everything that has been said: what is awaited, or how the call ended. */
    function drawEnd() {
        const last = turns.at(-1)?.turn, { status, usage, error } = watched;
        const answering = last?.role === 'assistant';
        log.classList.toggle('is-running', running(watched));
        end.classList.toggle('is-failed', status === 'failed');
        if (running(watched)) {
            end.textContent = lost ? t('calls.lost') : !answering ? t('calls.waiting') : !last.text && !last.tools ? t('calls.thinking') : '';
            return;
        }
        const read = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
        end.textContent = [
            t('calls.' + status), ...(watched.ms === undefined ? [] : [took(watched)]),
            ...(read ? [t('calls.tokens', { input: number(read), output: number(usage.output) })] : []),
            ...(usage?.cacheRead ? [t('calls.cached', { cached: number(usage.cacheRead) })] : []),
            ...(error ? [error] : [])
        ].join(' · ');
    }
    function drawOutput() {
        output.hidden = !watched;
        if (!watched) return;
        const { name, book } = nameOf(watched);
        el('name').textContent = name;
        el('about').textContent = [
            book, watched.modelName, running(watched) ? t('calls.runningFor', { time: took(watched) }) : `${dayOf(watched.at)} ${clock(watched.at)}`,
            watched.rebuilt && t('calls.rebuilt')
        ].filter(Boolean).join(' · ');
        drawEnd();
        send.disabled = asking || running(watched);
        formNote.textContent = askProblem || t(running(watched) ? 'calls.askLater' : 'calls.askNote');
        formNote.classList.toggle('is-failed', !!askProblem);
        if (atEnd) log.scrollTop = log.scrollHeight;
        toEnd.hidden = atEnd || !running(watched);
    }
    function take({ call, turn, is, add }) {
        if (call) watched = heard({ ...call, modelName: watched.modelName });
        if (turn === undefined) return;
        const shown = turns[turn] ||= createTurn(), before = shown.turn;
        fillTurn(shown, is || { ...before, text: before.text + add.text, thinking: before.thinking + add.thinking });
    }
    /** Brings what has been said in the call and, while it runs, what is being said; a lost connection is taken up again. */
    async function watch() {
        watching?.abort();
        const { signal } = watching = new AbortController();
        for (let wait = 1000; ; wait = Math.min(wait * 2, 15000)) {
            try {
                for await (const event of service.follow(watched.id, signal)) {
                    if (signal.aborted) return;
                    lost = false;
                    wait = 1000;
                    take(event);
                    drawOutput();
                }
                if (signal.aborted) return;
                if (!running(watched)) { drawList(); return void refresh(); }
            } catch (error) {
                if (signal.aborted) return;
                if (error.status) {
                    watched = { ...watched, status: 'failed', error: error.message };
                    return drawOutput();
                }
            }
            lost = true;
            drawOutput();
            await new Promise(resolve => { setTimeout(resolve, wait); });
            if (signal.aborted) return;
        }
    }
    function choose(id) {
        const call = calls.find(entry => entry.id === id);
        view.classList.add('is-open');
        if (!call || id === watched?.id) return;
        watched = call;
        history.replaceState(null, '', '/calls?id=' + encodeURIComponent(id));
        // Of a call that is over the beginning is read first.
        atEnd = goesOn = running(call);
        lost = false;
        askProblem = '';
        for (const { root } of turns) root.remove();
        turns = [];
        log.scrollTop = 0;
        drawList();
        drawOutput();
        void watch();
    }

    log.addEventListener('scroll', () => {
        atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
        toEnd.hidden = atEnd || !running(watched);
    }, { passive: true });
    toEnd.onclick = () => { atEnd = true; drawOutput(); log.focus(); };
    el('back').onclick = () => {
        view.classList.remove('is-open');
        rows.get(watched?.id)?.root.focus();
    };
    filter.oninput = drawList;
    question.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        form.requestSubmit();
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const text = question.value.trim(), { id } = watched;
        if (!text || asking || running(watched)) return;
        asking = true;
        goesOn = false;
        askProblem = '';
        drawOutput();
        try {
            await service.ask(id, text);
            if (watched?.id !== id) return;
            question.value = '';
            atEnd = true;
            void watch();
            void refresh();
        } catch (error) {
            if (watched?.id === id) askProblem = error.message;
        } finally {
            asking = false;
            if (session) drawOutput();
        }
    });
    document.addEventListener('visibilitychange', () => { if (session && !document.hidden) void refresh(); });
    onLocaleChange(() => {
        if (!session) return;
        drawn = '';
        drawList();
        for (const shown of turns) fillTurn(shown, shown.turn);
        drawOutput();
    });

    return {
        open() {
            view.hidden = false;
            session = new AbortController();
            ticking = setInterval(() => {
                for (const call of calls) if (running(call) && rows.has(call.id)) row(call);
                if (running(watched)) drawOutput();
            }, 1000);
            void refresh();
        },
        close() {
            if (!session) return;
            session.abort();
            session = null;
            watching?.abort();
            clearTimeout(timer);
            clearInterval(ticking);
            view.hidden = output.hidden = true;
            view.classList.remove('is-open', 'has-calls');
            for (const { root } of turns) root.remove();
            calls = [];
            turns = [];
            watched = null;
            loaded = false;
            problem = askProblem = drawn = filter.value = question.value = '';
            rows.clear();
            list.replaceChildren();
        }
    };
}
