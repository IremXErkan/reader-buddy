'use strict';
// Pi-only persistent chat turn orchestrator:
// - Loads/creates chat thread in ChatModel
// - Compacts overflowing chat history using Pi one-shot prompt
// - Builds catalog & citation tracker (S1, S2, ...)
// - Runs Pi agentic session with book/workspace/vault/web tools
// - Persists user + assistant messages and citations

const path = require('node:path');
const { buildContextWindow, compactOverflow } = require('../../../models/chat.model');
const { stripInternalWrappers } = require('../../../utils/text');
const { httpError } = require('../../../utils/http-error');
const { t } = require('../../../utils/locale');

function createChatAgent({ chatStore, chatBooks, characters = null }) {
    async function runTurn({
        uid,
        providerId,
        model,
        chatId = null,
        question,
        excerpt = '',
        activeBook = null,
        currentContext = {},
        scopeMode = null,
        scopeBooks = null,
        spoilerMode = null,
        characterId = null,
        language = 'tr',
        piDriver,
        piHome,
        workspaceDir = null,
        vaultDir = null,
        vaultSearch = null,
        emit,
        signal
    }) {
        if (!piDriver || !piHome) {
            throw httpError(500, t('server.noPi'));
        }
        const canonical = chatBooks.canonicalBook(activeBook);
        const activeBookId = canonical?.id || null;

        let chat;
        let messages = [];
        if (chatId) {
            const existing = chatStore.get(uid, chatId);
            chat = existing.chat;
            messages = existing.messages;
            const patch = {};
            if (scopeMode && scopeMode !== chat.scopeMode) patch.scopeMode = scopeMode;
            if (scopeBooks && JSON.stringify(scopeBooks) !== JSON.stringify(chat.scopeBooks)) patch.scopeBooks = scopeBooks;
            if (spoilerMode && spoilerMode !== chat.spoilerMode) patch.spoilerMode = spoilerMode;
            if (providerId && providerId !== chat.provider) patch.provider = providerId;
            if (model !== undefined && model !== chat.model) patch.model = model;
            if (Object.keys(patch).length) chat = chatStore.update(uid, chat.id, patch);
        } else {
            // A chat stays with whoever it began with; only a character the reader has met can be picked.
            const character = characterId && characters
                ? characters.open(uid, characterId, activeBookId, { unlimited: spoilerMode === 'full' })
                : null;
            chat = chatStore.create(uid, {
                characterId: character?.id || null,
                bookId: activeBookId,
                provider: providerId,
                model,
                scopeMode: scopeMode || (activeBookId ? 'auto' : 'library'),
                scopeBooks: scopeBooks || [],
                spoilerMode: spoilerMode || 'reading'
            });
        }

        const runSinglePrompt = promptText =>
            piDriver.runPrompt(providerId, piHome, { prompt: promptText, model, signal, emit() {} });

        // Context window & automatic rolling compaction for long conversations.
        const win = buildContextWindow(messages, chat);
        let summary = win.summary;
        if (win.overflow.length) {
            emit?.({ status: t('server.memoryUpdating') });
            summary = await compactOverflow({
                chat,
                overflow: win.overflow,
                chatStore,
                uid,
                signal,
                run: runSinglePrompt
            });
        }

        const unlimited = chat.spoilerMode === 'full', roleBookId = activeBookId || chat.bookId;
        const character = chat.characterId && characters ? characters.profile(uid, chat.characterId, roleBookId, { unlimited }) : null;
        const catalog = await chatBooks.buildCatalog(uid, {
            knownBooks: character && !unlimited ? characters.knownBooks(uid, roleBookId) : null,
            activeBookId: activeBookId || chat.bookId,
            currentContext,
            scopeMode: chat.scopeMode,
            scopeBooks: chat.scopeBooks,
            spoilerMode: chat.spoilerMode
        });

        const sourcesById = new Map();
        let nextSourceNum = 1;
        const addSource = src => {
            for (const existing of sourcesById.values()) {
                if (existing.bookId === src.bookId && existing.sectionIndex === src.sectionIndex &&
                    existing.page === src.page && Math.abs((existing.offset || 0) - (src.offset || 0)) < 180) {
                    return existing.sourceId;
                }
            }
            const sourceId = 'S' + (nextSourceNum++);
            sourcesById.set(sourceId, { sourceId, ...src });
            return sourceId;
        };

        if (canonical && excerpt) {
            addSource({
                bookId: canonical.id,
                title: canonical.title,
                isPdf: /\.pdf$/i.test(canonical.fileName || ''),
                page: currentContext?.page ?? null,
                sectionIndex: currentContext?.chapterIndex ?? (currentContext?.page ? currentContext.page - 1 : 0),
                label: canonical.title + (currentContext?.page ? ` · s. ${currentContext.page}` : ''),
                sectionTitle: currentContext?.section || '',
                offset: 0,
                quote: String(excerpt).replace(/\s+/gu, ' ').trim().slice(0, 100)
            });
        }

        const rawAnswer = await piDriver.runChatTurn({
            providerId,
            model,
            piHome,
            workspaceDir: workspaceDir || path.join(piHome, '..', 'workspace'),
            vaultDir,
            vaultSearch,
            chat,
            character,
            language,
            win,
            summary,
            catalog,
            canonical,
            currentContext,
            question,
            excerpt,
            addSource,
            chatBooks,
            messagesCount: messages.length,
            emit,
            signal
        });

        // Defense-in-depth: never let echoed internal context wrappers reach stored prose.
        const finalAnswer = stripInternalWrappers(rawAnswer);

        // Match explicitly cited sources first, plus consulted read/search sources used in this turn. What a character
        // looked up before speaking stays behind the scenes.
        const citedIds = new Set([...finalAnswer.matchAll(/\[{1,2}(S\d+)(?:\|[^\]\n]+)?\]{1,2}/gu)].map(m => m[1]));
        const cited = [...citedIds].map(id => sourcesById.get(id)).filter(Boolean);
        const consulted = [...sourcesById.values()].filter(s => s.sourceId !== 'S1' || !canonical || citedIds.has('S1'));
        const usedSources = (cited.length || character ? cited : consulted.filter(s => s.sourceId !== 'S1')).slice(0, 8);

        const saved = chatStore.appendTurn(uid, chat.id, {
            user: {
                content: question,
                bookId: activeBookId,
                page: currentContext?.page ?? null,
                section: currentContext?.section || ''
            },
            assistant: {
                content: finalAnswer,
                bookId: activeBookId,
                page: currentContext?.page ?? null,
                section: currentContext?.section || '',
                sources: usedSources
            },
            provider: providerId,
            model: model ?? chat.model,
            bookId: chat.bookId || activeBookId
        });

        emit?.({
            chat: saved.chat,
            message: saved.messages.at(-1),
            sources: usedSources
        });
        return { ...saved, sources: usedSources };
    }

    return { runTurn };
}

module.exports = { createChatAgent };
