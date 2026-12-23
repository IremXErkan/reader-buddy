import { live, localeTag, onLocaleChange, t } from '../frontend/src/i18n/index.js';
import { createCharacterUi } from './reader-character.js';

// Never silently spend a different subscription when the preferred account is offline.
export function fillProviders(select, accounts, preferred, fallback = 'gemini') {
    const linked = accounts.filter(item => item.linked);
    select.replaceChildren(...linked.map(item => new Option(item.name, item.id)));
    if (!linked.length) return;
    // With a single account there is nothing to choose.
    const target = linked.some(item => item.id === preferred) ? preferred : linked.length === 1 ? linked[0].id : fallback;
    if (!linked.some(item => item.id === target)) {
        const placeholder = new Option('', '');
        live(placeholder, 'textContent', () => t('chatPanel.pickAccount'));
        placeholder.disabled = true;
        select.prepend(placeholder);
        select.value = '';
    } else select.value = target;
}

export function fillModels(select, account) {
    const models = account?.models || [];
    const preferred = select.value;
    select.replaceChildren(...models.map(m => new Option(m.name, m.id)));
    select.closest('label').hidden = !models.length;
    if (models.length) select.value = models.some(m => m.id === preferred) ? preferred : account.defaultModel;
}

const INITIAL_CHAT_COUNT = 6;
const SCOPE_LABELS = { auto: 'scopeAuto', series: 'scopeSeries', selected: 'scopeSelected', library: 'scopeLibrary', book: 'scopeBook' };

function relativeAge(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Date.now() - ts);
    const min = Math.floor(diff / 60000);
    if (min < 1) return t('chatPanel.now');
    if (min < 60) return t('chatPanel.minutes', { count: min });
    const hr = Math.floor(min / 60);
    if (hr < 24) return t('chatPanel.hours', { count: hr });
    const day = Math.floor(hr / 24);
    if (day < 30) return t('chatPanel.days', { count: day });
    return new Intl.DateTimeFormat(localeTag(), { day: 'numeric', month: 'short' }).format(ts);
}

function sourceHref(source) {
    const params = new URLSearchParams({ from: 'chat' });
    if (source.isPdf && source.page) params.set('page', String(source.page));
    else if (Number.isInteger(source.sectionIndex)) params.set('ch', String(source.sectionIndex));
    if (source.quote) params.set('find', source.quote.slice(0, 80));
    return '/book/' + encodeURIComponent(source.bookId) + '?' + params.toString();
}

function renderInline(parent, text, sourceMap, activateSource, sameBook) {
    const token = /\[\[([^\]\n|]+)\|([^\]\n]+)\]\]|\[(S\d+)\]|`([^`\n]+)`|\*\*([^*\n]+)\*\*/gu;
    let at = 0;
    for (const match of text.matchAll(token)) {
        if (match.index > at) parent.append(text.slice(at, match.index));
        if (match[1] || match[3]) {
            const id = match[1] || match[3];
            const src = sourceMap.get(id);
            const fallbackLabel = src ? (sameBook(src.bookId) && src.sectionTitle ? src.sectionTitle : src.label) : match[0];
            const label = match[2] || fallbackLabel;
            if (src) {
                const a = document.createElement('a');
                a.className = 'ai-inline-cite';
                a.textContent = label;
                a.href = sourceHref(src);
                if (!sameBook(src.bookId)) {
                    a.target = '_blank';
                    a.rel = 'noopener noreferrer';
                } else {
                    a.onclick = event => { event.preventDefault(); activateSource(src); };
                }
                parent.append(a);
            } else parent.append(match[0]);
        } else if (match[4]) {
            const code = document.createElement('code');
            code.textContent = match[4];
            parent.append(code);
        } else if (match[5]) {
            const strong = document.createElement('strong');
            strong.textContent = match[5];
            parent.append(strong);
        }
        at = match.index + match[0].length;
    }
    if (at < text.length) parent.append(text.slice(at));
}

function renderProse(container, text, sources, activateSource, sameBook) {
    container.replaceChildren();
    const sourceMap = new Map((sources || []).map(s => [s.sourceId, s]));
    const lines = String(text || '').split(/\r?\n/u);
    let ul = null;
    const flushList = () => { if (ul) { container.append(ul); ul = null; } };
    for (const raw of lines) {
        const line = raw.trimEnd();
        const bullet = line.match(/^\s*[-*•]\s+(.+)$/u);
        if (bullet) {
            if (!ul) ul = document.createElement('ul');
            const li = document.createElement('li');
            renderInline(li, bullet[1], sourceMap, activateSource, sameBook);
            ul.append(li);
            continue;
        }
        flushList();
        if (!line.trim()) continue;
        const p = document.createElement('p');
        renderInline(p, line, sourceMap, activateSource, sameBook);
        container.append(p);
    }
    flushList();

    if (sources?.length) {
        const bar = document.createElement('div');
        bar.className = 'ai-sources';
        for (const src of sources) {
            const a = document.createElement('a');
            a.className = 'ai-source-link';
            a.href = sourceHref(src);
            a.textContent = '📖 ' + (src.label || src.title);
            if (!sameBook(src.bookId)) {
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
            } else {
                a.onclick = event => { event.preventDefault(); activateSource(src); };
            }
            bar.append(a);
        }
        container.append(bar);
    }
}

export function createReaderChat({ context, accounts, send, characters, speech, settings, beforeSpeak, onAccounts, openSource }) {
    const el = id => document.getElementById(id);
    const panel = el('personal-ai');
    const tabs = [...panel.querySelectorAll('[data-view]')];
    const provider = el('ai-provider'), question = el('ai-question'), passage = el('ai-passage');
    const model = el('ai-model'), log = el('ai-log'), status = el('ai-status'), link = el('ai-login-link');
    const scopeModeSelect = el('ai-scope-mode'), spoilerToggle = el('ai-spoiler-toggle');
    const scopeBookList = el('ai-scope-book-list'), scopeBooksWrap = el('ai-scope-books-wrap');
    const chatList = el('ai-chat-list'), chatMore = el('ai-chat-more');

    let connected = [];
    let chats = [];
    let userBooks = [];
    let activeChatId = null;
    let activeMessages = [];
    let lastContextBookId = null;
    let showAllChats = false;
    let pendingDeleteId = null;
    let confirmActiveDelete = false;
    const wideQuery = matchMedia('(min-width: 780px)');
    let sidebarOpen = wideQuery.matches;
    wideQuery.addEventListener?.('change', e => { sidebarOpen = e.matches; if (isOpen()) update(); });
    let draft = { scopeMode: 'auto', scopeBooks: [], spoilerMode: 'reading' };

    let current, view, operation, preferred, pending, edited, pageTimer, latestPage, listing;
    const isOpen = () => panel.classList.contains('open');
    const character = createCharacterUi({ service: characters, speech, settings, beforeSpeak, onSelect: talkTo });
    const sameBook = bookId => !!current?.bookId && (bookId === current.bookId || current.canonicalId === bookId);

    async function callChats(action, body = {}, signal) {
        for await (const result of send('chats', action, body, signal)) return result;
        return null;
    }

    function clearLogin() {
        pending = null;
        el('ai-auth-step').hidden = el('ai-device').hidden = el('ai-confirm').hidden = el('ai-auth-info').hidden = true;
        el('ai-device-code').textContent = el('ai-code').value = el('ai-auth-info').textContent = '';
        el('ai-code-label').textContent = t('chat.confirmLabel');
        el('ai-code').placeholder = t('chat.confirmPlaceholder');
        link.removeAttribute('href');
    }
    el('ai-confirm').onsubmit = async event => {
        event.preventDefault();
        if (!pending) return;
        const { id, flow, signal } = pending;
        const code = el('ai-code').value.trim();
        el('ai-code').value = '';
        el('ai-confirm').hidden = true;
        try {
            for await (const _ of send(id, 'confirm', { code, flow }, signal)) {
                if (pending?.flow === flow) status.textContent = t('chatPanel.confirmChecking');
            }
        } catch (error) {
            if (!signal.aborted && pending?.flow === flow) {
                el('ai-confirm').hidden = false;
                status.textContent = error.message;
            }
        }
    };

    function activateSource(source) {
        if (sameBook(source.bookId) && openSource) {
            void openSource(source);
            return;
        }
        const url = sourceHref(source);
        if (current?.bookId) window.open(url, '_blank', 'noopener,noreferrer');
        else location.assign(url);
    }

    function appendMessage(role, content, sources = []) {
        const item = document.createElement('div');
        item.className = 'ai-' + role;
        if (role === 'answer') {
            renderProse(item, content, sources, activateSource, sameBook);
            if (content && character.selected() && character.canSpeak()) item.append(character.listenButton(content));
        } else item.textContent = content;
        log.append(item);
        return item;
    }

    function renderMessages() {
        log.replaceChildren();
        if (!activeMessages.length) {
            const p = document.createElement('p');
            p.className = 'ai-empty';
            p.textContent = character.selected()
                ? t('characterChat.knows', { name: character.selected().name })
                : current?.bookId
                ? t('chatPanel.emptyBook')
                : t('chatPanel.emptyLibrary');
            log.append(p);
        } else {
            for (const msg of activeMessages) {
                appendMessage(msg.role === 'user' ? 'user' : 'answer', msg.content, msg.sources || []);
            }
        }
        log.scrollTop = log.scrollHeight;
    }

    function renderScopePicker() {
        scopeModeSelect.value = draft.scopeMode;
        const isReading = draft.spoilerMode !== 'full';
        spoilerToggle.setAttribute('aria-pressed', String(isReading));
        spoilerToggle.textContent = t(isReading ? 'chatPanel.spoilerOn' : 'chatPanel.spoilerOff');
        spoilerToggle.title = t(isReading ? 'chatPanel.spoilerOnTitle' : 'chatPanel.spoilerOffTitle');
        scopeBooksWrap.hidden = draft.scopeMode !== 'selected';

        const scope = t('chatPanel.' + (SCOPE_LABELS[draft.scopeMode] || 'scopeAuto'), { count: draft.scopeBooks.length });
        el('ai-scope-summary').textContent = t(isReading ? 'chatPanel.scopeProtected' : 'chatPanel.scopeOpen', { scope });

        scopeBookList.replaceChildren();
        for (const book of userBooks) {
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = book.id;
            input.checked = draft.scopeBooks.includes(book.id);
            input.onchange = () => {
                const next = new Set(draft.scopeBooks);
                if (input.checked) next.add(book.id);
                else next.delete(book.id);
                void updateScope({ scopeBooks: [...next] });
            };
            const span = document.createElement('span');
            span.textContent = book.title;
            label.append(input, span);
            scopeBookList.append(label);
        }
    }

    function renderChatList() {
        chatList.replaceChildren();
        el('ai-chats-count').textContent = String(chats.length);
        const visible = showAllChats ? chats : chats.slice(0, INITIAL_CHAT_COUNT);
        if (!visible.length) {
            const empty = document.createElement('small');
            empty.className = 'ai-empty';
            empty.textContent = t('chatPanel.noChats');
            chatList.append(empty);
        }
        for (const chat of visible) {
            const row = document.createElement('div');
            row.className = 'ai-chat-row';
            row.dataset.active = String(chat.id === activeChatId);
            const pick = document.createElement('button');
            pick.type = 'button';
            pick.className = 'ai-chat-pick';
            pick.disabled = !!operation;
            const title = document.createElement('span');
            title.className = 'ai-chat-title';
            title.textContent = chat.title;
            const meta = document.createElement('span');
            meta.className = 'ai-chat-meta';
            const bookName = userBooks.find(b => b.id === chat.bookId)?.title || t(chat.bookId ? 'chatPanel.bookFallback' : 'nav.library');
            const left = document.createElement('span');
            left.textContent = chat.characterName ? chat.characterName + ' · ' + bookName : bookName;
            const right = document.createElement('span');
            right.textContent = relativeAge(chat.updatedAt);
            meta.append(left, right);
            pick.append(title, meta);
            pick.onclick = () => void selectChat(chat.id);

            row.append(pick);
            if (pendingDeleteId === chat.id) {
                const ok = document.createElement('button');
                ok.type = 'button';
                ok.className = 'ai-chat-del-ok';
                ok.textContent = t('chatPanel.delete');
                ok.disabled = !!operation;
                ok.onclick = () => void removeChat(chat.id);
                const no = document.createElement('button');
                no.type = 'button';
                no.className = 'ai-chat-del-no';
                no.textContent = '×';
                no.setAttribute('aria-label', t('chat.giveUp'));
                no.onclick = () => { pendingDeleteId = null; renderChatList(); };
                row.append(ok, no);
            } else {
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'ai-chat-del';
                del.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i>';
                del.setAttribute('aria-label', t('chatPanel.deleteNamed', { title: chat.title }));
                del.title = t('chatPanel.deleteTitle');
                del.disabled = !!operation;
                del.onclick = () => { pendingDeleteId = chat.id; renderChatList(); };
                row.append(del);
            }
            chatList.append(row);
        }
        const remaining = chats.length - visible.length;
        if (chats.length > INITIAL_CHAT_COUNT) {
            chatMore.hidden = false;
            chatMore.textContent = showAllChats ? t('chatPanel.showLess') : t('chatPanel.showMore', { count: remaining });
        } else {
            chatMore.hidden = true;
        }
    }

    function update() {
        if (!current) return;
        const busy = !!operation;
        const possible = !!provider.value;
        const inChat = view === 'chat';
        for (const tab of tabs) {
            tab.setAttribute('aria-pressed', String(tab.dataset.view === view));
            tab.disabled = busy || (tab.dataset.view !== 'accounts' && !provider.options.length);
        }
        panel.classList.toggle('has-sidebar', inChat && sidebarOpen);
        el('ai-chats-toggle').setAttribute('aria-expanded', String(sidebarOpen));
        el('ai-new-chat').hidden = !inChat;
        el('ai-delete-active').hidden = !inChat || !activeChatId;
        el('ai-delete-bar').hidden = !confirmActiveDelete || !activeChatId;
        panel.querySelectorAll('[data-account]').forEach(b => { b.disabled = busy || b.dataset.missing === 'true'; });
        el('ai-accounts').hidden = view !== 'accounts';
        el('ai-work').hidden = view === 'accounts';
        el('ai-context').hidden = !current.bookId;
        el('ai-context-title').textContent = t(current.truncated ? 'chatPanel.passageCut' : 'chatPanel.passage', {
            place: current.selected ? t('chatPanel.selectedText') : t('common.page', { page: current.page }),
            length: passage.value.length.toLocaleString(localeTag())
        });
        el('ai-sharing').textContent = t('chatPanel.sharing');
        el('ai-stop').hidden = !busy;
        for (const ctrl of [model, provider, passage, question, el('ai-refresh'), el('ai-new-chat'), el('ai-sidebar-new'),
            el('ai-delete-active'), scopeModeSelect, spoilerToggle, el('ai-scope-all'), el('ai-scope-none')]) {
            if (ctrl) ctrl.disabled = busy;
        }
        el('ai-send').disabled = busy || !possible || !question.value.trim();
        character.setBusy(busy);
        question.placeholder = t(character.selected() ? 'characterChat.placeholder' : 'chat.questionPlaceholder');
        renderScopePicker();
        renderChatList();
    }

    function choose(next) {
        view = next;
        status.textContent = '';
        update();
        if (view !== 'accounts') {
            renderMessages();
            if (matchMedia('(pointer: fine)').matches) question.focus({ preventScroll: true });
        }
    }

    /** Puts another account of a provider in use; `said` is what the panel says then. */
    const changeAccount = (id, { number }, said) => run(async signal => {
        status.textContent = t('chatPanel.switching');
        for await (const _ of send(id, 'switch', { account: number }, signal)) signal.throwIfAborted();
        await load(signal, false);
        status.textContent = t(said, { n: number });
    });

    /** The quota of the account in use is used up: the reader decides whether another one goes on. */
    function offerOthers() {
        const id = provider.value;
        for (const other of connected.find(item => item.id === id)?.others || []) {
            const go = document.createElement('button');
            go.type = 'button';
            go.className = 'ai-go-on';
            go.textContent = t('chatPanel.goOnWith', { n: other.number });
            go.title = other.name || '';
            go.onclick = () => changeAccount(id, other, 'chatPanel.switchedAsk');
            status.append(' ', go);
        }
    }

    async function run(task) {
        if (operation) return;
        const controller = operation = new AbortController();
        status.textContent = '';
        update();
        try { await task(controller.signal); }
        catch (error) {
            if (operation === controller) {
                status.textContent = controller.signal.aborted ? t('chatPanel.cancelled') : error.message;
                if (error.limited && !controller.signal.aborted) offerOthers();
            }
        } finally {
            if (operation === controller) {
                operation = null;
                clearLogin();
                if (current?.bookId && !edited && !current.selected && (latestPage !== current.page || !passage.value)) refresh();
                update();
            }
        }
    }

    const chatBook = () => current?.canonicalId || current?.bookId || null;
    /** The book whose characters are offered: the open one, or in the library the one the character is from. */
    const characterBook = () => chatBook()
        || (character.selected() && (chats.find(c => c.id === activeChatId)?.bookId || character.bookId)) || null;
    const loadCharacters = () => character.load({ bookId: characterBook(), spoilerMode: draft.spoilerMode });

    /** The list follows the open chat: its spoiler setting and, with a character, the book they are from. */
    const syncCharacters = () => {
        if (character.spoilerMode !== draft.spoilerMode || (character.selected() && character.bookId !== characterBook())) void loadCharacters();
    };

    /** Someone else was picked: their last chat about this book goes on, or a new one begins. */
    function talkTo(picked) {
        const last = chats.find(c => (c.characterId || null) === (picked?.id || null) && (!chatBook() || c.bookId === chatBook()));
        if (last) void selectChat(last.id);
        else startNewChat();
    }

    function accountChanged() {
        const account = connected.find(item => item.id === provider.value);
        character.setAccount({ provider: provider.value || null, model: model.value || null, canImage: !!account?.piProLinked || provider.value === 'gpt' });
    }

    function startNewChat() {
        character.stop();
        activeChatId = null;
        activeMessages = [];
        confirmActiveDelete = false;
        pendingDeleteId = null;
        draft = {
            scopeMode: current?.bookId ? 'auto' : 'library',
            scopeBooks: [],
            // A character met only without spoiler protection stays reachable in a new chat with them.
            spoilerMode: character.selected() ? draft.spoilerMode : 'reading'
        };
        syncCharacters();
        if (matchMedia('(max-width: 779px)').matches) sidebarOpen = false;
        renderMessages();
        update();
        if (matchMedia('(pointer: fine)').matches) question.focus({ preventScroll: true });
    }

    function applyLoadedChat(chat, messages = []) {
        character.show(chat.characterId ? { id: chat.characterId, name: chat.characterName || t('characterChat.fallbackName') } : null);
        activeChatId = chat.id;
        activeMessages = messages;
        draft = {
            scopeMode: chat.scopeMode || 'auto',
            scopeBooks: chat.scopeBooks || [],
            spoilerMode: chat.spoilerMode || 'reading'
        };
        syncCharacters();
        if (chat.provider && [...provider.options].some(o => o.value === chat.provider)) {
            provider.value = chat.provider;
            preferred = provider.value;
            fillModels(model, connected.find(item => item.id === preferred));
            if (chat.model && [...model.options].some(o => o.value === chat.model)) {
                model.value = chat.model;
            }
            accountChanged();
        }
    }

    async function selectChat(chatId) {
        if (operation) return;
        pendingDeleteId = null;
        confirmActiveDelete = false;
        await run(async signal => {
            const data = await callChats('get', { chatId }, signal);
            if (!data?.chat) return;
            applyLoadedChat(data.chat, data.messages || []);
            if (matchMedia('(max-width: 779px)').matches) sidebarOpen = false;
            renderMessages();
        });
    }

    async function removeChat(chatId) {
        if (operation) return;
        pendingDeleteId = null;
        confirmActiveDelete = false;
        await run(async signal => {
            const data = await callChats('delete', { chatId }, signal);
            chats = data?.chats || chats.filter(c => c.id !== chatId);
            if (activeChatId === chatId) {
                const next = chats.find(c => !current?.bookId || c.bookId === (current.canonicalId || current.bookId));
                if (next) {
                    const loaded = await callChats('get', { chatId: next.id }, signal);
                    applyLoadedChat(loaded.chat, loaded.messages || []);
                } else {
                    startNewChat();
                }
            }
            renderMessages();
            status.textContent = t('chatPanel.chatDeleted');
        });
    }

    async function updateScope(patch) {
        draft = { ...draft, ...patch };
        if (patch.scopeMode === 'selected') el('ai-scope').open = true;
        update();
        syncCharacters();
        if (!activeChatId || operation) return;
        try {
            const data = await callChats('update', { chatId: activeChatId, ...patch });
            if (data?.chat) {
                chats = chats.map(c => c.id === data.chat.id ? data.chat : c);
                renderChatList();
            }
        } catch (error) {
            status.textContent = error.message;
        }
    }

    async function load(signal, pickInitial = false) {
        const list = await accounts(signal);
        signal.throwIfAborted();
        onAccounts(list);
        fillProviders(provider, list, preferred);
        connected = list;
        fillModels(model, list.find(item => item.id === provider.value));
        accountChanged();

        try {
            const chatData = await callChats('list', {}, signal);
            chats = chatData?.chats || [];
            userBooks = chatData?.books || [];
        } catch {
            chats = [];
            userBooks = [];
        }

        if (pickInitial) {
            const targetBookId = current?.canonicalId || current?.bookId || null;
            const switchedBook = targetBookId !== lastContextBookId;
            lastContextBookId = targetBookId;
            if (switchedBook || (activeChatId && !chats.some(c => c.id === activeChatId))) {
                const match = targetBookId
                    ? chats.find(c => c.bookId === targetBookId || (c.scopeBooks || []).includes(targetBookId))
                    : chats[0];
                if (match) {
                    const data = await callChats('get', { chatId: match.id }, signal);
                    applyLoadedChat(data.chat, data.messages || []);
                } else {
                    character.show(null);
                    activeChatId = null;
                    activeMessages = [];
                    draft = {
                        scopeMode: targetBookId ? 'auto' : 'library',
                        scopeBooks: [],
                        spoilerMode: 'reading'
                    };
                }
            } else if (activeChatId) {
                const data = await callChats('get', { chatId: activeChatId }, signal);
                activeMessages = data.messages || [];
            }
            listing = loadCharacters();
        }

        renderConnections();
    }

    /** The accounts of a provider that wait beside the one in use, and the way to add one. */
    function accountList(row, actions, item, startAction) {
        const small = (text, handler) => {
            const node = document.createElement('button');
            node.type = 'button';
            node.className = 'ai-conn-secondary';
            node.textContent = text;
            node.onclick = handler;
            return node;
        };
        const line = (key, { number, name }, ...buttons) => {
            const node = document.createElement('div'), text = document.createElement('span');
            node.className = 'ai-conn-account';
            text.textContent = [t('chatPanel.' + key, { n: number }), name].filter(Boolean).join(' · ');
            node.append(text, ...buttons);
            return node;
        };
        const method = item.id === 'gemini' ? { method: item.piMode === 'ultra' ? 'ultra' : 'pro' } : {};
        if (item.others.length) row.append(line('accountInUse', item.account), ...item.others.map(other => line('accountWaiting', other,
            small(t('chatPanel.useAccount'), () => changeAccount(item.id, other, 'chatPanel.switched')),
            small(t('chatPanel.removeAccount'), () => startAction('disconnect', 'pi', t('chatPanel.disconnecting'), { account: other.number })))));
        actions.append(small(t('chatPanel.addAccount'), () => startAction('connect', 'pi', t('chatPanel.preparingSignIn', { name: item.name }), { add: true, ...method })));
    }

    function renderConnections() {
        const rows = el('ai-connections');
        rows.replaceChildren();
        for (const item of connected) {
            const row = document.createElement('div');
            const name = document.createElement('strong'), state = document.createElement('small');
            const actions = document.createElement('div');
            actions.className = 'ai-conn-actions';
            const button = document.createElement('button');
            name.textContent = item.name;
            const piLabel = item.id === 'gemini' && item.piLinked
                ? (item.piProLinked && item.piUltraLinked ? 'Pi · Pro & Ultra' : item.piProLinked ? 'Pi · Pro' : item.piUltraLinked ? 'Pi · Ultra' : 'Pi')
                : 'Pi';
            const engineTag = item.piLinked
                ? t('chatPanel.connected', { plan: piLabel })
                : t(item.saved ? 'chatPanel.sessionInvalid' : 'chatPanel.notConnected');
            state.textContent = engineTag;
            row.dataset.linked = String(item.linked);

            const startAction = (targetAction, engine, labelVerb, extra = {}) => run(async signal => {
                status.textContent = labelVerb;
                for await (const event of send(item.id, targetAction, { ...(engine ? { engine } : {}), ...extra }, signal)) {
                    signal.throwIfAborted();
                    if (event.flow) {
                        pending = { flow: event.flow, id: item.id, signal };
                        if (event.promptLabel) el('ai-code-label').textContent = event.promptLabel;
                        if (event.promptPlaceholder) el('ai-code').placeholder = event.promptPlaceholder;
                        el('ai-confirm').hidden = false;
                        el('ai-auth-step').hidden = false;
                    }
                    if (event.deviceCode) {
                        el('ai-device-code').textContent = event.deviceCode;
                        el('ai-device').hidden = false;
                        el('ai-auth-step').hidden = false;
                    }
                    if (event.info) {
                        el('ai-auth-info').textContent = event.info;
                        el('ai-auth-info').hidden = false;
                        el('ai-auth-step').hidden = false;
                    }
                    if (event.url) {
                        link.href = event.url;
                        link.textContent = t('chatPanel.openSignIn', { name: item.name, host: new URL(event.url).hostname });
                        el('ai-auth-step').hidden = false;
                        status.textContent = t('chatPanel.waitingApproval');
                        link.focus({ preventScroll: true });
                        el('ai-auth-step').scrollIntoView({ block: 'nearest' });
                    }
                }
                clearLogin();
                if (targetAction === 'disconnect' && !extra.account && preferred === item.id) preferred = null;
                await load(signal, false);
                status.textContent = targetAction === 'disconnect'
                    ? t('chatPanel.disconnected')
                    : [...provider.options].some(option => option.value === item.id)
                        ? t('chatPanel.connectedNow', { name: item.name })
                        : t('chatPanel.notVerified');
            });

            if (item.id === 'gemini' && item.piProAvailable !== undefined) {
                if (item.piProAvailable || item.piProLinked) {
                    const proBtn = document.createElement('button');
                    proBtn.type = 'button';
                    proBtn.dataset.account = item.id;
                    if (item.piProLinked) {
                        proBtn.textContent = item.piUltraLinked ? t('chatPanel.disconnectPlan', { plan: 'Pro' }) : t('chatPanel.disconnect');
                        proBtn.onclick = () => startAction('disconnect', item.piUltraLinked ? 'pi' : 'all', t('chatPanel.disconnecting'), item.piUltraLinked ? { mode: 'pro' } : {});
                    } else {
                        proBtn.textContent = t('chatPanel.signInWith', { name: 'Gemini Pro' });
                        proBtn.onclick = () => startAction('connect', 'pi', t('chatPanel.preparingSignIn', { name: 'Gemini Pro (Antigravity)' }), { method: 'pro' });
                    }
                    actions.append(proBtn);
                }
                const ultraBtn = document.createElement('button');
                ultraBtn.type = 'button';
                ultraBtn.dataset.account = item.id;
                if (item.piUltraLinked) {
                    ultraBtn.textContent = item.piProLinked ? t('chatPanel.disconnectPlan', { plan: 'Ultra' }) : t('chatPanel.disconnect');
                    ultraBtn.onclick = () => startAction('disconnect', item.piProLinked ? 'pi' : 'all', t('chatPanel.disconnecting'), item.piProLinked ? { mode: 'ultra' } : {});
                } else {
                    if (item.piProAvailable && !item.piProLinked) ultraBtn.className = 'ai-conn-secondary';
                    ultraBtn.textContent = t('chatPanel.signInWith', { name: 'Gemini Ultra' });
                    ultraBtn.onclick = () => startAction('connect', 'pi', t('chatPanel.preparingSignIn', { name: 'Gemini Ultra' }), { method: 'ultra' });
                }
                actions.append(ultraBtn);
            } else {
                button.type = 'button';
                button.dataset.account = item.id;
                button.dataset.missing = String(!item.installed && !item.saved);
                if (item.piLinked) {
                    button.textContent = t('chatPanel.disconnect');
                    button.onclick = () => startAction('disconnect', 'all', t('chatPanel.disconnecting'));
                } else {
                    button.textContent = t('chatPanel.signInWith', { name: item.name });
                    button.onclick = () => startAction('connect', 'pi', t('chatPanel.preparingSignIn', { name: item.name }));
                }
                actions.append(button);
            }

            row.append(name, state, actions);
            if (item.linked && item.others) accountList(row, actions, item, startAction);
            rows.append(row);
        }
    }

    function ask(event) {
        event.preventDefault();
        if (el('ai-send').disabled) return;
        if (current.bookId && !edited && !current.selected) refresh();
        character.stop();
        character.unlock();
        run(async signal => {
            const body = {
                mode: 'chat',
                persistent: true,
                chatId: activeChatId,
                model: model.value,
                excerpt: passage.value,
                bookId: current.bookId || (activeChatId ? undefined : characterBook() || undefined),
                question: question.value.trim(),
                page: current.page,
                section: current.section,
                chapterIndex: current.chapterIndex,
                chapterEndSnippet: current.chapterEndSnippet,
                chapterRatio: current.chapterRatio,
                scopeMode: draft.scopeMode,
                scopeBooks: draft.scopeBooks,
                spoilerMode: draft.spoilerMode,
                ...(activeChatId ? {} : { characterId: character.selected()?.id || null })
            };
            const label = body.question;
            log.querySelector('.ai-empty')?.remove();
            appendMessage('user', label);
            const activity = document.createElement('p');
            activity.className = 'ai-activity';
            activity.hidden = true;
            log.append(activity);
            const reply = appendMessage('answer', '');
            let rawAnswer = '';
            let finalSources = [];
            let renderFrame = 0;
            const flushRender = () => {
                if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
                renderProse(reply, rawAnswer, finalSources, activateSource, sameBook);
                log.scrollTop = log.scrollHeight;
            };
            const scheduleRender = () => {
                if (renderFrame) return;
                renderFrame = requestAnimationFrame(() => {
                    renderFrame = 0;
                    renderProse(reply, rawAnswer, finalSources, activateSource, sameBook);
                    log.scrollTop = log.scrollHeight;
                });
            };
            status.textContent = t('chatPanel.answering', { name: provider.selectedOptions[0].text });
            try {
                for await (const event of send(provider.value, 'ask', body, signal)) {
                    signal.throwIfAborted();
                    if (event.status) {
                        status.textContent = event.status;
                        activity.textContent = event.status;
                        activity.hidden = false;
                        log.scrollTop = log.scrollHeight;
                    }
                    if (event.reset) {
                        if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
                        rawAnswer = '';
                        reply.replaceChildren();
                    }
                    if (event.delta) {
                        activity.hidden = true;
                        rawAnswer += event.delta;
                        scheduleRender();
                    }
                    if (event.text) {
                        activity.hidden = true;
                        rawAnswer = event.text;
                        flushRender();
                    }
                    if (event.sources) {
                        finalSources = event.sources;
                        flushRender();
                    }
                    if (event.chat) {
                        activeChatId = event.chat.id;
                        chats = [event.chat, ...chats.filter(c => c.id !== event.chat.id)];
                    }
                    if (event.message) {
                        activeMessages = [...activeMessages, { role: 'user', content: label, page: body.page }, event.message];
                    }
                }
                if (renderFrame) flushRender();
                signal.throwIfAborted();
                activity.remove();
                question.value = '';
                status.textContent = t('chatPanel.stored');
                if (character.selected() && character.canSpeak()) {
                    const listen = character.listenButton(rawAnswer);
                    reply.append(listen);
                    character.answered(rawAnswer, listen);
                }
            } catch (error) {
                if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
                activity.remove();
                if (isOpen() && operation?.signal === signal) renderMessages();
                throw error;
            }
        });
    }

    function refresh() {
        current = context();
        latestPage = current.page;
        edited = false;
        showLocation();
        passage.value = current.text;
        update();
    }

    function showLocation() {
        const location = el('ai-location');
        location.textContent = current.page ? t('chatPanel.shortPage', { title: current.title, page: current.page }) : current.title;
        location.title = [current.title, current.section].filter(Boolean).join(' · ');
    }

    /** Opens the panel. `talk` names a character of the book to speak with. */
    async function open(talk = '') {
        if (isOpen()) return;
        panel.inert = false;
        panel.classList.add('open');
        panel.setAttribute('aria-hidden', 'false');
        el('book-ai').setAttribute('aria-expanded', 'true');
        el('library-ai').setAttribute('aria-expanded', 'true');
        provider.replaceChildren();
        el('ai-connections').replaceChildren();
        refresh();
        el('ai-context').open = !!current.selected;
        choose('accounts');
        el('ai-close').focus({ preventScroll: true });
        await run(async signal => {
            status.textContent = t('chatPanel.checkingAccounts');
            await load(signal, true);
            choose(provider.options.length ? 'chat' : 'accounts');
        });
        if (!talk) return;
        await listing;
        if (isOpen() && view === 'chat' && !character.meet(talk)) status.textContent = t('chatPanel.notMet', { name: talk });
    }

    function close() {
        if (!isOpen()) return;
        clearTimeout(pageTimer);
        character.close();
        operation?.abort();
        operation = null;
        confirmActiveDelete = false;
        pendingDeleteId = null;
        panel.classList.remove('open');
        panel.inert = true;
        panel.setAttribute('aria-hidden', 'true');
        el('book-ai').setAttribute('aria-expanded', 'false');
        el('library-ai').setAttribute('aria-expanded', 'false');
        clearLogin();
        question.value = passage.value = '';
        log.replaceChildren();
        current = null;
    }

    for (const id of ['library-ai', 'book-ai']) {
        el(id).hidden = false;
        el(id).addEventListener('mousedown', event => event.preventDefault());
        el(id).onclick = () => isOpen() ? close() : open();
    }
    for (const tab of tabs) tab.onclick = () => choose(tab.dataset.view);
    el('ai-refresh').onmousedown = e => e.preventDefault();
    el('ai-refresh').onclick = refresh;
    document.addEventListener('mouseup', event => {
        if (current?.bookId && !operation && event.target.closest('#book-content') && !getSelection().isCollapsed) {
            refresh();
            el('ai-context').open = true;
        }
    });
    el('ai-close').onclick = close;
    el('ai-stop').onclick = () => operation?.abort();
    el('ai-new-chat').onclick = startNewChat;
    el('ai-sidebar-new').onclick = startNewChat;
    el('ai-chats-toggle').onclick = () => { sidebarOpen = !sidebarOpen; update(); };
    chatMore.onclick = () => { showAllChats = !showAllChats; renderChatList(); };
    el('ai-delete-active').onclick = () => { confirmActiveDelete = !confirmActiveDelete; update(); };
    el('ai-delete-cancel').onclick = () => { confirmActiveDelete = false; update(); };
    el('ai-delete-confirm').onclick = () => { if (activeChatId) void removeChat(activeChatId); };
    scopeModeSelect.onchange = () => void updateScope({ scopeMode: scopeModeSelect.value });
    spoilerToggle.onclick = () => void updateScope({ spoilerMode: draft.spoilerMode === 'full' ? 'reading' : 'full' });
    el('ai-scope-all').onclick = () => void updateScope({ scopeMode: 'selected', scopeBooks: userBooks.map(b => b.id) });
    el('ai-scope-none').onclick = () => void updateScope({ scopeBooks: [] });

    provider.onchange = () => {
        preferred = provider.value;
        fillModels(model, connected.find(item => item.id === preferred));
        accountChanged();
        if (activeChatId && !operation) void callChats('update', { chatId: activeChatId, provider: preferred, model: model.value }).catch(() => {});
        choose(view);
    };
    model.onchange = () => {
        accountChanged();
        if (activeChatId && !operation) void callChats('update', { chatId: activeChatId, model: model.value }).catch(() => {});
    };
    question.oninput = update;
    passage.oninput = () => { edited = true; update(); };
    question.onkeydown = event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) ask(event);
    };
    el('ai-form').onsubmit = ask;

    onLocaleChange(() => {
        if (!isOpen()) return;
        const { title, section } = context();
        current = { ...current, title, section };
        showLocation();
        renderConnections();
        if (!operation) {
            clearLogin();
            status.textContent = '';
            if (view !== 'accounts' && !activeMessages.length) renderMessages();
        }
        update();
    });

    return {
        open,
        close,
        isOpen,
        hush: character.stop,
        reset() {
            close();
            character.reset();
            preferred = null;
            chats = [];
            userBooks = [];
            activeChatId = null;
            activeMessages = [];
            lastContextBookId = null;
        },
        pageChanged(page) {
            if (!current?.bookId) return;
            latestPage = page;
            clearTimeout(pageTimer);
            if (current.page === page && passage.value) return;
            pageTimer = setTimeout(() => {
                if (current && !edited && !current.selected && !operation) refresh();
            }, 180);
        }
    };
}
