'use strict';
// Antigravity ACP provider for Pi: session lifecycle, permission policy,
// Pi streamSimple adapter, and isolated Google OAuth account helpers via agy.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { agyExecutable, runAgyAuth } = require('./agy-cli.service');
const { httpError } = require('../../../utils/http-error');
const { parseModelVariant, pickDefaultModel } = require('../registry.service');
const {
    ACP_PROVIDER_ID,
    ACP_API_ID,
    ACP_AUTH_SENTINEL,
    ACP_BRIDGE_NAME,
    ACP_MODELS,
    buildAcpRuntimeModel,
    MAX_HANDOFF_CHARS,
    MAX_HANDOFF_MSG_CHARS,
    TOOL_BATCH_COALESCE_MS,
    isRecord,
    sanitizeText,
    redactText,
    AcpRpcError,
    AcpRpcConnection,
    PiMcpToolBridge,
    AcpClient,
    turnsOfPrompt
} = require('./acp-transport.service');
const { t } = require('../../../utils/locale');

const MAX_REFUSALS = 2;
const WITHOUT_TOOL = 'The tool you called is not available here and did not run. Do not call it again. Go on without it and give the whole answer now.';

function isInternalPiMcpToolCall(toolCall, bridgeName = ACP_BRIDGE_NAME, agyHome = null) {
    if (!toolCall || typeof toolCall !== 'object') return false;
    const rawName = String(toolCall.name || toolCall.title || '').toLowerCase();
    const input = isRecord(toolCall.args)
        ? toolCall.args
        : (isRecord(toolCall.rawInput) ? toolCall.rawInput : null);

    // `agy` names a tool of a server `mcp_<server>_<tool>` or `mcp__<server>__<tool>`, or calls it through `call_mcp_tool`.
    if (new RegExp(`^mcp_{1,2}${bridgeName}_{1,2}\\w`, 'i').test(rawName)) return true;
    if (rawName === 'call_mcp_tool') {
        const srv = typeof input?.ServerName === 'string'
            ? input.ServerName
            : (typeof input?.serverName === 'string' ? input.serverName : '');
        if (srv === bridgeName) return true;
    }
    if (rawName === 'read_file' && agyHome) {
        const filePath = typeof input?.Path === 'string'
            ? input.Path
            : (typeof input?.path === 'string' ? input.path : toolCall.locations?.[0]?.path);
        if (typeof filePath === 'string' && filePath.trim()) {
            const root = path.resolve(agyHome);
            const target = path.resolve(root, filePath);
            const rel = path.relative(root, target);
            const insideHome = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
            const mcpSeg = new RegExp(`[/\\\\]mcp[/\\\\]${bridgeName}[/\\\\]`, 'i');
            if (insideHome && mcpSeg.test(target)) return true;
        }
    }
    return false;
}

function decidePermission(params, { bridgeName = ACP_BRIDGE_NAME, agyHome = null, allowTools = true } = {}) {
    if (allowTools && isInternalPiMcpToolCall(params?.toolCall, bridgeName, agyHome)) {
        const opts = Array.isArray(params?.options) ? params.options : [];
        const picked = opts.find(o => o.kind === 'allow_once')
            || opts.find(o => o.kind === 'allow_always')
            || opts.find(o => /\ballow\b|\bapprove\b|\byes\b/i.test(String(o.name || '')));
        if (picked?.optionId) {
            return { outcome: { outcome: 'selected', optionId: picked.optionId } };
        }
    }
    console.warn(`[acp] refused tool ${redactText(params?.toolCall?.name || params?.toolCall?.title || '?').slice(0, 80)}`);
    return { outcome: { outcome: 'cancelled' } };
}

function systemPromptReuseKey(systemAppend) {
    // Pi appends a `<model>...</model>` system message on in-place `setModel()` switches;
    // ignore only those identity blocks so ACP reuses the live session and switches via RPC.
    return String(systemAppend || '')
        .replace(/<model>[\s\S]*?<\/model>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function buildAcpSystemPromptAppend(systemPrompt, piTools, bridgeName = ACP_BRIDGE_NAME) {
    const parts = [];
    if (systemPrompt && String(systemPrompt).trim()) {
        parts.push(String(systemPrompt).trim());
    }
    if (Array.isArray(piTools) && piTools.length > 0) {
        const names = piTools.map(t => t.name).join(', ');
        parts.push([
            `Reader native tools are connected on the MCP server "${bridgeName}": ${names}.`,
            `ALWAYS invoke Reader book/file/web/MCP tools through call_mcp_tool with ServerName: "${bridgeName}" (never try shell commands, file writes, or reading files outside the workspace).`
        ].join('\n'));
    } else {
        parts.push('Tools are disabled for this task. Answer directly without invoking any tools.');
    }
    return parts.join('\n\n');
}

function messagePlainText(m) {
    if (!m) return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
        return m.content.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
    }
    return '';
}

function historyPrefixParts(messages, upToIndex) {
    if (!Array.isArray(messages) || upToIndex < 0) return [];
    const parts = [];
    const end = Math.min(upToIndex, messages.length - 1);
    for (let i = 0; i <= end; i++) {
        const m = messages[i];
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
        const text = messagePlainText(m);
        parts.push(`${i}:${m.role}:${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`);
    }
    return parts;
}

function historyPrefixFingerprint(messages, upToIndex) {
    return historyPrefixParts(messages, upToIndex).join('\n');
}

function buildPriorContextHandoff(messages, lastUserIndex) {
    const prior = messages.slice(0, lastUserIndex).filter(m => m.role === 'user' || m.role === 'assistant');
    if (!prior.length) return null;
    const lines = [];
    let budget = MAX_HANDOFF_CHARS;
    for (let i = prior.length - 1; i >= 0; i--) {
        const m = prior[i];
        const text = messagePlainText(m);
        if (!text) continue;
        const isCompactionSummary = m.role === 'user' && (/<summary>/i.test(text) || /^The conversation history before this point was compacted/i.test(text));
        const limit = isCompactionSummary ? MAX_HANDOFF_CHARS : MAX_HANDOFF_MSG_CHARS;
        const clean = text.length > limit ? text.slice(0, limit) + '…' : text;
        const entry = `[${m.role === 'user' ? 'User' : 'Assistant'}]: ${clean}`;
        if (entry.length + 2 > budget && lines.length > 0) break;
        lines.unshift(entry);
        budget -= entry.length + 2;
    }
    if (!lines.length) return null;
    return ['<pi_conversation_context>', 'Prior turns in this chat:', ...lines, '</pi_conversation_context>'].join('\n\n');
}

function extractSystemAndTools(context, piAi) {
    const messages = Array.isArray(context?.messages) ? context.messages : [];
    const sysParts = [];
    if (typeof context?.systemPrompt === 'string' && context.systemPrompt.trim()) {
        sysParts.push(context.systemPrompt.trim());
    }
    for (const m of messages) {
        if (m.role === 'system') {
            if (isRecord(m.sections)) {
                const { preamble, ...rest } = m.sections;
                if (typeof preamble === 'string' && preamble.trim()) sysParts.push(preamble.trim());
                for (const val of Object.values(rest)) {
                    if (typeof val === 'string' && val.trim()) sysParts.push(val.trim());
                }
            }
            if (typeof m.content === 'string' && m.content.trim()) sysParts.push(m.content.trim());
            else if (Array.isArray(m.content)) {
                const t = m.content.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
                if (t) sysParts.push(t);
            }
        }
    }
    let tools = [];
    if (typeof piAi?.getCurrentTools === 'function') {
        try {
            const fromMsgs = piAi.getCurrentTools(messages);
            if (Array.isArray(fromMsgs) && fromMsgs.length) tools = fromMsgs;
        } catch {}
    }
    if (!tools.length && Array.isArray(context?.tools)) {
        tools = context.tools;
    }
    return { systemPrompt: sysParts.join('\n\n'), tools };
}

class AcpSessionManager {
    constructor(options = {}) {
        this.agyHome = options.agyHome;
        this.clientFactory = options.clientFactory || (opts => new AcpClient(opts));
        this.mcpBridge = new PiMcpToolBridge(ACP_BRIDGE_NAME);
        this.client = null;
        this.sessionId = null;
        this.sessionCwd = null;
        this.toolsSignature = '';
        this.systemPromptSignature = '';
        this.availableModels = [];
        this.configOptions = [];
        this.currentModelId = null;
        this.currentThoughtLevel = null;
        this.syncedUserIndex = null;
        this.syncedPrefixParts = null;
        this.syncedPrefixFingerprint = null;
        this.activeTurn = null;
        this.unsubscribeUpdates = null;
        this.updateListeners = new Set();
        this.allowTools = true;
        this.toolRefused = false;
    }

    hasUnsyncedHistory(messages, lastUserIndex) {
        if (!this.sessionId || this.syncedUserIndex == null) return false;
        if (lastUserIndex <= this.syncedUserIndex) return true;
        if (this.syncedPrefixFingerprint != null && historyPrefixFingerprint(messages, this.syncedUserIndex) !== this.syncedPrefixFingerprint) {
            return true;
        }
        const delta = messages.slice(this.syncedUserIndex + 1, lastUserIndex);
        for (const msg of delta) {
            if (!msg) continue;
            if (msg.role === 'user') return true;
            if (msg.role === 'assistant' && msg.provider && msg.provider !== ACP_PROVIDER_ID) return true;
        }
        return false;
    }

    markSynced(userIndex, messages) {
        this.syncedUserIndex = userIndex;
        if (Array.isArray(messages)) {
            this.syncedPrefixParts = historyPrefixParts(messages, userIndex);
            this.syncedPrefixFingerprint = this.syncedPrefixParts.join('\n');
        } else {
            this.syncedPrefixParts = null;
            this.syncedPrefixFingerprint = null;
        }
    }

    /** Record an intentional in-place prune of the just-synced user message (e.g. `summaryLabel`
     * context edit) without invalidating the live ACP session or disabling rewrite detection. */
    markLastUserPruned(prunedText) {
        if (!this.sessionId || this.syncedUserIndex == null || !Array.isArray(this.syncedPrefixParts)) return;
        const text = String(prunedText ?? '').trim();
        const targetPrefix = `${this.syncedUserIndex}:user:`;
        const idx = this.syncedPrefixParts.findLastIndex(part => part.startsWith(targetPrefix));
        if (idx < 0) return;
        this.syncedPrefixParts[idx] = `${this.syncedUserIndex}:user:${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`;
        this.syncedPrefixFingerprint = this.syncedPrefixParts.join('\n');
    }

    async resetSession() {
        this.cancelActiveTurn('Antigravity ACP session reset');
        const oldSession = this.sessionId;
        this.sessionId = null;
        this.sessionCwd = null;
        this.toolsSignature = '';
        this.systemPromptSignature = '';
        this.currentModelId = null;
        this.currentThoughtLevel = null;
        this.syncedUserIndex = null;
        this.syncedPrefixParts = null;
        this.syncedPrefixFingerprint = null;
        if (oldSession && this.client?.isAlive) {
            await this.client.closeSession(oldSession);
        }
    }

    onSessionUpdate(handler) {
        this.updateListeners.add(handler);
        return () => this.updateListeners.delete(handler);
    }

    getActiveTurn() { return this.activeTurn; }
    setActiveTurn(turn) { this.activeTurn = turn || null; }

    cancelActiveTurn(reason) {
        const turn = this.activeTurn;
        this.activeTurn = null;
        if (turn) turn.cancel(reason);
        this.mcpBridge.rejectAllPending(new Error(reason || 'Antigravity ACP turn cancelled'));
    }

    async ensureSession({ cwd, systemPrompt, piTools = [], signal }) {
        const workDir = cwd || process.cwd();
        const tools = Array.isArray(piTools) ? piTools : [];
        this.allowTools = tools.length > 0;
        const signature = tools.map(t => t.name).sort().join(',');

        if (tools.length > 0) {
            this.mcpBridge.setTools(tools);
            await this.mcpBridge.start();
        } else {
            await this.mcpBridge.stop();
        }

        const systemAppend = buildAcpSystemPromptAppend(systemPrompt, tools, this.mcpBridge.name);
        const systemKey = systemPromptReuseKey(systemAppend);
        const client = await this._ensureClient(workDir, signal);
        if (this.sessionId && this.sessionCwd === workDir && this.toolsSignature === signature && this.systemPromptSignature === systemKey) {
            return { client, sessionId: this.sessionId, isFresh: false };
        }

        if (this.sessionId && client.isAlive) {
            await client.closeSession(this.sessionId);
        }

        const mcpServers = [];
        const bridgeCfg = this.mcpBridge.getAcpServerConfig();
        if (tools.length > 0 && bridgeCfg) mcpServers.push(bridgeCfg);

        const created = await client.newSession({
            cwd: workDir,
            mcpServers,
            ...(systemAppend ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } } : {})
        }, signal);

        this.sessionId = created.sessionId;
        this.sessionCwd = workDir;
        this.toolsSignature = signature;
        this.systemPromptSignature = systemKey;
        this.availableModels = created.models?.availableModels || [];
        if (Array.isArray(created.configOptions)) this._ingestConfigOptions(created.configOptions);
        if (!this.currentModelId && created.models?.currentModelId) this.currentModelId = created.models.currentModelId;
        if (this.agyHome) cacheCatalogForAgyHome(this.agyHome, created);
        return { client, sessionId: this.sessionId, isFresh: true };
    }

    async syncModelAndThinking({ modelId, thinkingLevel, signal }) {
        if (!this.client?.isAlive || !this.sessionId) return modelId;
        const parsed = parseModelVariant(modelId);
        const base = parsed ? parsed.modelId : String(modelId || '').trim();
        const level = thinkingLevel ? String(thinkingLevel).trim().toLowerCase() : (parsed ? parsed.thinkingLevel : null);
        const combined = level && !String(modelId || '').toLowerCase().endsWith(`-${level}`)
            ? `${base}-${level}`
            : String(modelId || '').trim();
        const availIds = new Set(this.availableModels.map(m => m.modelId));

        const modelOpt = this.configOptions.find(o => o.id === 'model' || o.category === 'model');
        if (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length) {
            const values = modelOpt.options.map(o => o.value);
            const target = [combined, modelId, base].find(cand => cand && values.includes(cand));
            if (!target) {
                throw httpError(400, `Antigravity ACP bu modeli sunmuyor: ${combined || modelId}`);
            }
            const thoughtOpt = this.configOptions.find(o => o.id === 'thought_level' || o.category === 'thought_level');
            const tVals = Array.isArray(thoughtOpt?.options) ? thoughtOpt.options.map(o => o.value) : [];
            // Reject an explicit variant/level combo not advertised by live `availableModels` or `thought_level`.
            if (level && target === base) {
                if (availIds.size > 0 && !availIds.has(`${base}-${level}`) && !availIds.has(modelId)) {
                    throw httpError(400, t('server.acpModel', { model: combined }));
                }
                if (tVals.length > 0 && !tVals.includes(level)) {
                    throw httpError(400, t('server.acpLevel', { level }));
                }
            }
            if (target !== this.currentModelId) {
                const res = await this.client.setConfigOption(this.sessionId, modelOpt.id, target, signal);
                if (Array.isArray(res?.configOptions)) this._ingestConfigOptions(res.configOptions);
                this.currentModelId = target;
            }
            const activeThoughtOpt = this.configOptions.find(o => o.id === 'thought_level' || o.category === 'thought_level');
            if (activeThoughtOpt && level && Array.isArray(activeThoughtOpt.options)) {
                const activeVals = activeThoughtOpt.options.map(o => o.value);
                if (activeVals.includes(level) && level !== this.currentThoughtLevel) {
                    const res = await this.client.setConfigOption(this.sessionId, activeThoughtOpt.id, level, signal);
                    if (Array.isArray(res?.configOptions)) this._ingestConfigOptions(res.configOptions);
                    this.currentThoughtLevel = level;
                }
            }
            return this.currentModelId || target;
        }

        if (availIds.size > 0) {
            let targetRuntime = (level ? [combined, modelId] : [modelId, base]).find(cand => cand && availIds.has(cand));
            if (!targetRuntime && !level) {
                // Base model ID requested without an explicit thinking level: match ONLY variants of that same base model.
                const cur = this.currentModelId && this.currentModelId.startsWith(`${base}-`) && availIds.has(this.currentModelId)
                    ? this.currentModelId
                    : null;
                targetRuntime = cur
                    || (availIds.has(`${base}-low`) ? `${base}-low` : null)
                    || this.availableModels.find(m => m.modelId.startsWith(`${base}-`))?.modelId
                    || null;
            }
            if (!targetRuntime) {
                throw httpError(400, `Antigravity ACP bu modeli sunmuyor: ${combined || modelId}`);
            }
            if (targetRuntime !== this.currentModelId) {
                await this.client.setModel(this.sessionId, targetRuntime, signal);
                this.currentModelId = targetRuntime;
            }
            return this.currentModelId || targetRuntime;
        }

        const targetRuntime = combined || modelId;
        if (targetRuntime && targetRuntime !== this.currentModelId) {
            await this.client.setModel(this.sessionId, targetRuntime, signal);
            this.currentModelId = targetRuntime;
        }
        return this.currentModelId || targetRuntime;
    }

    async shutdown() {
        this.cancelActiveTurn('Antigravity ACP shutdown');
        const oldSession = this.sessionId;
        this.sessionId = null;
        this.sessionCwd = null;
        this.toolsSignature = '';
        this.currentModelId = null;
        this.currentThoughtLevel = null;
        this.syncedUserIndex = null;
        this.unsubscribeUpdates?.();
        this.unsubscribeUpdates = null;
        const client = this.client;
        this.client = null;
        if (client) {
            if (oldSession && client.isAlive) await client.closeSession(oldSession);
            await client.stop();
        }
        await this.mcpBridge.stop();
    }

    async _ensureClient(cwd, signal) {
        if (this.client?.isAlive) return this.client;
        this.unsubscribeUpdates?.();
        this.sessionId = null;
        this.syncedUserIndex = null;
        const client = this.clientFactory({
            cwd,
            agyHome: this.agyHome,
            onExit: () => {
                if (this.client === client) {
                    this.cancelActiveTurn('Antigravity ACP process exited');
                    this.sessionId = null;
                }
            }
        });
        client.setPermissionHandler(params => {
            const verdict = decidePermission(params, {
                bridgeName: this.mcpBridge.name,
                agyHome: this.agyHome,
                allowTools: this.allowTools
            });
            if (verdict.outcome.outcome === 'cancelled') this.toolRefused = true;
            return verdict;
        });
        this.unsubscribeUpdates = client.onSessionUpdate(n => {
            const u = n?.update;
            if (u?.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
                this._ingestConfigOptions(u.configOptions);
            }
            for (const fn of this.updateListeners) fn(n);
        });
        this.client = client;
        await client.start(signal);
        return client;
    }

    _ingestConfigOptions(options) {
        this.configOptions = options;
        const m = options.find(o => o.id === 'model' || o.category === 'model');
        if (m?.currentValue) this.currentModelId = m.currentValue;
        const t = options.find(o => o.id === 'thought_level' || o.category === 'thought_level');
        if (t?.currentValue) this.currentThoughtLevel = t.currentValue;
    }
}

function createAntigravityStreamSimple({ piAi, agyHome, cwd, clientFactory } = {}) {
    const manager = new AcpSessionManager({ agyHome, clientFactory });
    const streamSimple = (model, context, options) => {
        const stream = piAi.createAssistantMessageEventStream();

        void (async () => {
            const output = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: 'stop',
                timestamp: Date.now()
            };
            let activeBlock = null;
            let finished = false;
            let resolveWait = null;
            let onAbort = null;

            const closeActive = () => {
                if (!activeBlock) return;
                if (activeBlock.kind === 'thinking') {
                    stream.push({ type: 'thinking_end', contentIndex: activeBlock.index, content: activeBlock.block.thinking, partial: output });
                } else {
                    stream.push({ type: 'text_end', contentIndex: activeBlock.index, content: activeBlock.block.text, partial: output });
                }
                activeBlock = null;
            };
            const appendThinking = delta => {
                if (!delta || finished) return;
                if (activeBlock && activeBlock.kind !== 'thinking') closeActive();
                if (!activeBlock) {
                    const block = { type: 'thinking', thinking: '' };
                    output.content.push(block);
                    activeBlock = { kind: 'thinking', index: output.content.length - 1, block };
                    stream.push({ type: 'thinking_start', contentIndex: activeBlock.index, partial: output });
                }
                activeBlock.block.thinking += delta;
                stream.push({ type: 'thinking_delta', contentIndex: activeBlock.index, delta, partial: output });
            };
            const appendText = delta => {
                if (!delta || finished) return;
                if (activeBlock && activeBlock.kind !== 'text') closeActive();
                if (!activeBlock) {
                    const block = { type: 'text', text: '' };
                    output.content.push(block);
                    activeBlock = { kind: 'text', index: output.content.length - 1, block };
                    stream.push({ type: 'text_start', contentIndex: activeBlock.index, partial: output });
                }
                activeBlock.block.text += delta;
                stream.push({ type: 'text_delta', contentIndex: activeBlock.index, delta, partial: output });
            };
            const finishTools = (turn, calls) => {
                if (finished) return;
                finished = true;
                closeActive();
                turn.detachSink();
                for (const call of calls) {
                    const block = { type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments };
                    output.content.push(block);
                    const idx = output.content.length - 1;
                    stream.push({ type: 'toolcall_start', contentIndex: idx, partial: output });
                    stream.push({ type: 'toolcall_delta', contentIndex: idx, delta: JSON.stringify(call.arguments), partial: output });
                    stream.push({ type: 'toolcall_end', contentIndex: idx, toolCall: block, partial: output });
                }
                output.stopReason = 'toolUse';
                stream.push({ type: 'done', reason: 'toolUse', message: output });
                stream.end();
                resolveWait?.();
            };
            const finishDone = result => {
                if (finished) return;
                // `agy` reports a used-up quota as an ordinary answer, not as an error.
                const said = output.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
                if (said.length < 400 && /^\W*(?:\w+ )?quota reached\b/i.test(said)) return finishError(new Error(said));
                finished = true;
                closeActive();
                const u = result?.usage;
                if (u) {
                    const inp = u.inputTokens || 0;
                    const out = (u.outputTokens || 0) + (u.thoughtTokens || 0);
                    const cr = u.cachedReadTokens || 0;
                    const cw = u.cachedWriteTokens || 0;
                    output.usage = {
                        input: inp,
                        output: out,
                        cacheRead: cr,
                        cacheWrite: cw,
                        totalTokens: u.totalTokens || (inp + out + cr + cw),
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
                    };
                }
                output.stopReason = result?.stopReason === 'max_tokens' ? 'length' : (result?.stopReason === 'cancelled' ? 'aborted' : 'stop');
                if (output.stopReason === 'aborted') {
                    stream.push({ type: 'error', reason: 'aborted', error: output });
                } else {
                    stream.push({ type: 'done', reason: output.stopReason === 'length' ? 'length' : 'stop', message: output });
                }
                stream.end();
                resolveWait?.();
            };
            const finishError = (err, aborted) => {
                if (finished) return;
                finished = true;
                closeActive();
                output.stopReason = aborted ? 'aborted' : 'error';
                output.errorMessage = redactText(err?.message || String(err));
                stream.push({ type: 'error', reason: aborted ? 'aborted' : 'error', error: output });
                stream.end();
                resolveWait?.();
            };

            try {
                const messages = Array.isArray(context?.messages) ? context.messages : [];
                const trailing = [];
                for (let i = messages.length - 1; i >= 0; i--) {
                    if (messages[i].role === 'toolResult') trailing.unshift(messages[i]);
                    else break;
                }
                const existingTurn = manager.getActiveTurn();
                if (existingTurn && trailing.length > 0) {
                    const matched = trailing
                        .map(msg => ({ pending: existingTurn.suspendedCalls.get(msg.toolCallId), msg }))
                        .filter(x => x.pending);
                    if (matched.length > 0) {
                        stream.push({ type: 'start', partial: output });
                        const waitPromise = new Promise(resolve => { resolveWait = resolve; });
                        if (options?.signal) {
                            onAbort = () => {
                                manager.cancelActiveTurn('Antigravity ACP request aborted');
                                finishError(new Error('Antigravity ACP request aborted'), true);
                            };
                            if (options.signal.aborted) return onAbort();
                            options.signal.addEventListener('abort', onAbort, { once: true });
                        }
                        existingTurn.attachSink({
                            onThinking: appendThinking,
                            onText: appendText,
                            onToolBatch: calls => finishTools(existingTurn, calls),
                            onPromptDone: finishDone,
                            onPromptError: finishError
                        });
                        for (const { pending, msg } of matched) {
                            existingTurn.suspendedCalls.delete(msg.toolCallId);
                            const content = (msg.content || []).map(item => {
                                if (item.type === 'text') return { type: 'text', text: sanitizeText(item.text) };
                                if (item.type === 'image' && item.data && item.mimeType) return { type: 'image', data: item.data, mimeType: item.mimeType };
                                return null;
                            }).filter(Boolean);
                            pending.resolve({
                                content: content.length ? content : [{ type: 'text', text: msg.isError ? 'Tool failed.' : '(no output)' }],
                                isError: !!msg.isError
                            });
                        }
                        await waitPromise;
                        return;
                    }
                }

                if (existingTurn) manager.cancelActiveTurn('Superseded by new turn');
                let lastUserIndex = -1;
                for (let i = messages.length - 1; i >= 0; i--) {
                    if (messages[i].role === 'user') { lastUserIndex = i; break; }
                }
                if (lastUserIndex < 0) throw new Error('Antigravity ACP requires a user message');

                const { systemPrompt, tools } = extractSystemAndTools(context, piAi);
                if (manager.hasUnsyncedHistory(messages, lastUserIndex)) {
                    await manager.resetSession();
                }
                const ensured = await manager.ensureSession({
                    cwd,
                    systemPrompt,
                    piTools: tools,
                    signal: options?.signal
                });
                await manager.syncModelAndThinking({
                    modelId: model.id,
                    thinkingLevel: options?.reasoning,
                    signal: options?.signal
                });

                const promptBlocks = [];
                const lastUser = messages[lastUserIndex];
                if (typeof lastUser.content === 'string') {
                    if (lastUser.content.trim()) promptBlocks.push({ type: 'text', text: sanitizeText(lastUser.content) });
                } else if (Array.isArray(lastUser.content)) {
                    for (const item of lastUser.content) {
                        if (item?.type === 'text' && item.text) promptBlocks.push({ type: 'text', text: sanitizeText(item.text) });
                        else if (item?.type === 'image' && item.data && item.mimeType) promptBlocks.push({ type: 'image', data: item.data, mimeType: item.mimeType });
                    }
                }
                if (!promptBlocks.length) promptBlocks.push({ type: 'text', text: '' });
                if (ensured.isFresh && lastUserIndex > 0) {
                    const handoff = buildPriorContextHandoff(messages, lastUserIndex);
                    if (handoff) promptBlocks.unshift({ type: 'text', text: handoff });
                }

                stream.push({ type: 'start', partial: output });

                const suspendedCalls = new Map();
                let currentSink = null;
                let queuedCalls = [];
                let batchTimer = null;
                let completedResult = null;
                let completedError = null;
                let cancelled = false;
                // While the parts of a long message are being handed over, what the model says is no answer yet.
                let handingOver = false;
                let cleanedUp = false;

                const flushBatch = () => {
                    if (batchTimer) { clearTimeout(batchTimer); batchTimer = null; }
                    if (!queuedCalls.length || !currentSink) return;
                    const batch = queuedCalls;
                    queuedCalls = [];
                    currentSink.onToolBatch(batch);
                };
                const cleanup = () => {
                    if (cleanedUp) return;
                    cleanedUp = true;
                    if (batchTimer) { clearTimeout(batchTimer); batchTimer = null; }
                    unsubUpdates();
                    manager.mcpBridge.setToolCallHandler(null);
                    if (manager.getActiveTurn() === controller) manager.setActiveTurn(null);
                };
                const controller = {
                    sessionId: ensured.sessionId,
                    suspendedCalls,
                    cancel: reason => {
                        cancelled = true;
                        const err = new Error(reason || 'Antigravity ACP request aborted');
                        for (const [id, p] of suspendedCalls) { suspendedCalls.delete(id); p.reject(err); }
                        for (const p of queuedCalls) p.reject(err);
                        queuedCalls = [];
                        ensured.client.cancel(ensured.sessionId);
                        cleanup();
                    },
                    attachSink: sink => {
                        currentSink = sink;
                        if (queuedCalls.length) flushBatch();
                        else if (completedResult) { const r = completedResult; completedResult = null; sink.onPromptDone(r); }
                        else if (completedError) { const e = completedError; completedError = null; sink.onPromptError(e.err, e.aborted); }
                    },
                    detachSink: () => { currentSink = null; }
                };

                const unsubUpdates = manager.onSessionUpdate(n => {
                    if (n.sessionId !== ensured.sessionId || handingOver) return;
                    const u = n.update;
                    if (u.sessionUpdate === 'agent_thought_chunk' && typeof u.content?.text === 'string') {
                        currentSink?.onThinking(sanitizeText(u.content.text));
                    } else if (u.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
                        if (u.content.text.trim()) manager.toolRefused = false;
                        currentSink?.onText(sanitizeText(u.content.text));
                    }
                });
                manager.mcpBridge.setToolCallHandler(call => {
                    if (cancelled) return call.reject(new Error('Antigravity ACP turn cancelled'));
                    if (handingOver) return call.reject(new Error('The message is not complete yet. Answer OK and wait for its last part.'));
                    suspendedCalls.set(call.id, call);
                    queuedCalls.push(call);
                    if (!batchTimer && currentSink) batchTimer = setTimeout(flushBatch, TOOL_BATCH_COALESCE_MS);
                });
                manager.setActiveTurn(controller);

                const waitPromise = new Promise(resolve => { resolveWait = resolve; });
                controller.attachSink({
                    onThinking: appendThinking,
                    onText: appendText,
                    onToolBatch: calls => finishTools(controller, calls),
                    onPromptDone: finishDone,
                    onPromptError: finishError
                });
                if (options?.signal) {
                    onAbort = () => {
                        controller.cancel('Antigravity ACP request aborted');
                        finishError(new Error('Antigravity ACP request aborted'), true);
                    };
                    if (options.signal.aborted) return onAbort();
                    options.signal.addEventListener('abort', onAbort, { once: true });
                }

                const deliver = async () => {
                    const turns = turnsOfPrompt(promptBlocks), parts = turns.length, usage = {};
                    for (let i = 0; ; i++) {
                        handingOver = i < parts - 1;
                        manager.toolRefused = false;
                        const res = await ensured.client.prompt({ sessionId: ensured.sessionId, prompt: turns[i] });
                        for (const [key, count] of Object.entries(res?.usage || {})) if (Number.isFinite(count)) usage[key] = (usage[key] || 0) + count;
                        // `agy` ends the turn at a refused tool, however it is refused: nothing was said after it, so the answer is asked for.
                        if (!handingOver && manager.toolRefused && turns.length < parts + MAX_REFUSALS) turns.push([{ type: 'text', text: WITHOUT_TOOL }]);
                        if (i === turns.length - 1 || cancelled || res?.stopReason !== 'end_turn') return res?.usage ? { ...res, usage } : res;
                    }
                };
                void deliver()
                    .then(res => {
                        manager.markSynced(lastUserIndex, messages);
                        cleanup();
                        if (currentSink) currentSink.onPromptDone(res);
                        else completedResult = res;
                    })
                    .catch(err => {
                        cleanup();
                        const error = err instanceof Error ? err : new Error(String(err));
                        const aborted = cancelled || /\baborted\b/i.test(error.message);
                        if (currentSink) currentSink.onPromptError(error, aborted);
                        else completedError = { err: error, aborted };
                    });

                await waitPromise;
            } catch (err) {
                finishError(err instanceof Error ? err : new Error(String(err)), Boolean(options?.signal?.aborted));
            } finally {
                if (options?.signal && onAbort) options.signal.removeEventListener('abort', onAbort);
            }
        })();

        return stream;
    };

    return {
        streamSimple,
        markLastUserPruned: text => manager.markLastUserPruned(text),
        resetSession: () => manager.resetSession(),
        shutdown: () => manager.shutdown()
    };
}

function isAvailable() {
    return !!agyExecutable();
}

function acpHome(piHome) {
    return path.join(piHome, 'antigravity');
}

function markerPath(piHome) {
    return path.join(acpHome(piHome), 'linked');
}

const STATUS_CACHE_TTL_MS = 60 * 1000;
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const statusCache = new Map();
const modelCache = new Map();
const modelInFlight = new Map();

function agyBinaryStamp() {
    const cmd = agyExecutable();
    if (!cmd?.[0]) return 'missing';
    try {
        const st = fs.statSync(cmd[0]);
        return `${cmd[0]}:${st.mtimeMs}:${st.size}`;
    } catch {
        return cmd[0];
    }
}

function markerStampForAgyHome(home) {
    try {
        const st = fs.statSync(path.join(home, 'linked'));
        return `${st.mtimeMs}:${st.size}`;
    } catch {
        return 'none';
    }
}

function formatAcpModelList(sessionResult) {
    const avail = Array.isArray(sessionResult?.models?.availableModels) ? sessionResult.models.availableModels : [];
    const configOptions = Array.isArray(sessionResult?.configOptions) ? sessionResult.configOptions : [];
    const modelOpt = configOptions.find(o => o.id === 'model' || o.category === 'model');
    const thoughtOpt = configOptions.find(o => o.id === 'thought_level' || o.category === 'thought_level');
    const baseOpts = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
    const baseValues = new Set(baseOpts.map(o => o.value).filter(Boolean));
    const baseNames = new Map(baseOpts.map(o => [o.value, o.name || o.value]));
    const thoughtOpts = Array.isArray(thoughtOpt?.options) ? thoughtOpt.options : [];
    const thoughtValues = new Set(thoughtOpts.map(o => String(o.value || '').toLowerCase()).filter(Boolean));

    const models = [];
    const seenIds = new Set();
    const runtimeMap = new Map();

    const addRuntimeBase = (id, name, reasoning) => {
        if (!id || runtimeMap.has(id)) return;
        runtimeMap.set(id, buildAcpRuntimeModel({ id, name: baseNames.get(id) || name || id, reasoning }));
    };

    if (avail.length > 0) {
        for (const item of avail) {
            const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
            if (!id || seenIds.has(id)) continue;
            seenIds.add(id);
            const parsed = parseModelVariant(id);
            let baseId = id;
            let thinkingLevel = null;
            if (baseValues.has(id)) {
                baseId = id;
                thinkingLevel = null;
            } else if (parsed && (baseValues.has(parsed.modelId) || (thoughtValues.size > 0 && thoughtValues.has(parsed.thinkingLevel)))) {
                baseId = parsed.modelId;
                thinkingLevel = parsed.thinkingLevel;
            }
            const name = (typeof item?.name === 'string' && item.name.trim()) ? item.name.trim() : id;
            models.push({ id, name, modelId: baseId, thinkingLevel, reasoning: !!thinkingLevel });
            addRuntimeBase(baseId, baseNames.get(baseId) || name, !!thinkingLevel);
        }
    } else if (baseOpts.length > 0) {
        for (const opt of baseOpts) {
            const baseId = typeof opt?.value === 'string' ? opt.value.trim() : '';
            if (!baseId) continue;
            const baseName = (typeof opt?.name === 'string' && opt.name.trim()) ? opt.name.trim() : baseId;
            if (thoughtOpts.length > 0) {
                for (const t of thoughtOpts) {
                    const level = typeof t?.value === 'string' ? t.value.trim().toLowerCase() : '';
                    if (!level) continue;
                    const id = `${baseId}-${level}`;
                    if (seenIds.has(id)) continue;
                    seenIds.add(id);
                    const tName = t.name || level.charAt(0).toUpperCase() + level.slice(1);
                    models.push({ id, name: `${baseName} (${tName})`, modelId: baseId, thinkingLevel: level, reasoning: true });
                }
                addRuntimeBase(baseId, baseName, true);
            } else if (!seenIds.has(baseId)) {
                seenIds.add(baseId);
                const parsed = parseModelVariant(baseId);
                const resolvedBase = parsed ? parsed.modelId : baseId;
                const resolvedLevel = parsed ? parsed.thinkingLevel : null;
                models.push({ id: baseId, name: baseName, modelId: resolvedBase, thinkingLevel: resolvedLevel, reasoning: !!resolvedLevel });
                addRuntimeBase(resolvedBase, baseName, !!resolvedLevel);
            }
        }
    }

    if (!models.length) return null;
    for (const opt of baseOpts) {
        if (opt?.value) addRuntimeBase(opt.value, opt.name || opt.value, thoughtOpts.length > 0);
    }
    const defaultModel = pickDefaultModel('gemini-4-neon-low', models, sessionResult?.models?.currentModelId || models[0].id);
    return {
        models,
        runtimeModels: [...runtimeMap.values()],
        defaultModel,
        currentModelId: sessionResult?.models?.currentModelId || null
    };
}

function cacheCatalogForAgyHome(home, sessionResult) {
    if (!home) return null;
    const formatted = formatAcpModelList(sessionResult);
    if (!formatted) return null;
    const stamp = `${agyBinaryStamp()}|${markerStampForAgyHome(home)}`;
    modelCache.set(path.resolve(home), { stamp, data: formatted, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
    return formatted;
}

function getCachedCatalog(piHome) {
    if (!piHome) return null;
    const home = acpHome(piHome);
    const cacheKey = path.resolve(home);
    const cached = modelCache.get(cacheKey);
    const stamp = `${agyBinaryStamp()}|${markerStampForAgyHome(home)}`;
    if (cached && cached.stamp === stamp && cached.expiresAt > Date.now()) return cached.data;
    return null;
}

function getCachedRuntimeModels(piHome) {
    return getCachedCatalog(piHome)?.runtimeModels || null;
}

function invalidateModelCache(piHome) {
    if (!piHome) return;
    const cacheKey = path.resolve(acpHome(piHome));
    modelCache.delete(cacheKey);
    modelInFlight.delete(cacheKey);
}

const MODEL_DISCOVERY_TIMEOUT_MS = 20 * 1000;

function raceWithSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
        return Promise.reject(signal.reason || Object.assign(new Error('Antigravity ACP request aborted'), { name: 'AbortError' }));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason || Object.assign(new Error('Antigravity ACP request aborted'), { name: 'AbortError' }));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            err => { signal.removeEventListener('abort', onAbort); reject(err); }
        );
    });
}

async function discoverModels(piHome, { signal, clientFactory, force = false, shareInFlight = false } = {}) {
    if (!piHome || (!clientFactory && !isAvailable())) return null;
    signal?.throwIfAborted?.();
    const home = acpHome(piHome);
    const cacheKey = path.resolve(home);
    const stamp = `${agyBinaryStamp()}|${markerStampForAgyHome(home)}`;
    const shared = !force && (!clientFactory || shareInFlight);
    if (shared) {
        const cached = modelCache.get(cacheKey);
        if (cached && cached.stamp === stamp && cached.expiresAt > Date.now()) return cached.data;
        const inflight = modelInFlight.get(cacheKey);
        if (inflight) return raceWithSignal(inflight, signal);
    }

    const probeController = new AbortController();
    const timer = setTimeout(() => {
        probeController.abort(new Error('Antigravity ACP model discovery timed out'));
    }, MODEL_DISCOVERY_TIMEOUT_MS);
    timer.unref?.();
    // Only bind caller abort directly when the probe is private to this caller.
    const onPrivateAbort = shared ? null : () => probeController.abort(signal.reason);
    if (onPrivateAbort && signal) signal.addEventListener('abort', onPrivateAbort, { once: true });

    const run = (async () => {
        const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'reader-agy-models-'));
        const factory = clientFactory || (opts => new AcpClient(opts));
        const client = factory({ cwd, agyHome: home });
        let sessionId = null;
        try {
            await client.start(probeController.signal);
            const created = await client.newSession({ cwd, mcpServers: [] }, probeController.signal);
            sessionId = created?.sessionId || null;
            const formatted = formatAcpModelList(created);
            if (formatted && (!clientFactory || shareInFlight)) {
                modelCache.set(cacheKey, { stamp, data: formatted, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
            }
            return formatted;
        } finally {
            clearTimeout(timer);
            if (onPrivateAbort && signal) signal.removeEventListener('abort', onPrivateAbort);
            if (sessionId && client.isAlive) await client.closeSession(sessionId).catch(() => {});
            await client.stop().catch(() => {});
            await fsp.rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        }
    })();

    if (shared) {
        modelInFlight.set(cacheKey, run);
        run.finally(() => {
            if (modelInFlight.get(cacheKey) === run) modelInFlight.delete(cacheKey);
        }).catch(() => {});
    }
    return raceWithSignal(run, signal);
}

function invalidateStatusCache(piHome) {
    if (!piHome) return;
    statusCache.delete(path.resolve(acpHome(piHome)));
    invalidateModelCache(piHome);
}

async function status(piHome, { signal } = {}) {
    const home = acpHome(piHome);
    const cacheKey = path.resolve(home);
    let mark = null;
    let mtimeMs = 0;
    try {
        const file = markerPath(piHome);
        const [st, raw] = await Promise.all([fsp.stat(file), fsp.readFile(file, 'utf8')]);
        mtimeMs = st.mtimeMs;
        mark = raw.trim();
    } catch {
        statusCache.delete(cacheKey);
        return null;
    }
    if (!mark || !isAvailable()) return null;
    const cached = statusCache.get(cacheKey);
    if (cached && cached.mark === mark && cached.mtimeMs === mtimeMs && cached.expiresAt > Date.now()) {
        return cached.identity;
    }
    try {
        const identity = await runAgyAuth('status', home, { signal });
        const verified = identity && identity === mark ? identity : null;
        if (verified) {
            statusCache.set(cacheKey, { mark, mtimeMs, identity: verified, expiresAt: Date.now() + STATUS_CACHE_TTL_MS });
        } else {
            statusCache.delete(cacheKey);
        }
        return verified;
    } catch {
        return null;
    }
}

async function login(piHome, { signal, emit, onInput } = {}) {
    if (!isAvailable()) throw httpError(503, t('server.noAgyHere'));
    const home = acpHome(piHome);
    invalidateStatusCache(piHome);
    await fsp.rm(home, { recursive: true, force: true, maxRetries: 3 });
    await fsp.mkdir(home, { recursive: true, mode: 0o700 });
    let completed = false;
    try {
        if (await runAgyAuth('status', home, { signal }).catch(() => null)) {
            throw httpError(409, t('server.sharedSession'));
        }
        await runAgyAuth('login', home, {
            signal,
            emit,
            onInput: onInput
                ? accept => onInput(accept, {
                    label: t('server.pasteCallback'),
                    placeholder: 'Yetkilendirme kodu veya https://antigravity.google/oauth-callback?...'
                })
                : undefined
        });
        const identity = await runAgyAuth('status', home, { signal });
        if (!identity) throw httpError(409, t('server.googleNotVerified'));
        signal?.throwIfAborted();
        await fsp.writeFile(markerPath(piHome), identity, { mode: 0o600 });
        const st = await fsp.stat(markerPath(piHome)).catch(() => null);
        if (st) statusCache.set(path.resolve(home), { mark: identity, mtimeMs: st.mtimeMs, identity, expiresAt: Date.now() + STATUS_CACHE_TTL_MS });
        completed = true;
        return identity;
    } finally {
        if (!completed) {
            invalidateStatusCache(piHome);
            await fsp.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        }
    }
}

async function disconnect(piHome) {
    invalidateStatusCache(piHome);
    await fsp.rm(acpHome(piHome), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

function registerProviderOnRuntime(runtime, piAi, { piHome, cwd, clientFactory, models } = {}) {
    const acp = createAntigravityStreamSimple({
        piAi,
        agyHome: piHome ? acpHome(piHome) : undefined,
        cwd,
        clientFactory
    });
    const runtimeModels = (Array.isArray(models) && models.length)
        ? models
        : (getCachedRuntimeModels(piHome) || ACP_MODELS);
    runtime.registerProvider(ACP_PROVIDER_ID, {
        name: 'Gemini Pro (Antigravity)',
        api: ACP_API_ID,
        apiKey: ACP_AUTH_SENTINEL,
        baseUrl: 'acp://agy',
        streamSimple: acp.streamSimple,
        models: runtimeModels
    });
    return acp;
}

module.exports = {
    ACP_PROVIDER_ID,
    ACP_API_ID,
    ACP_AUTH_SENTINEL,
    ACP_BRIDGE_NAME,
    ACP_MODELS,
    AcpRpcConnection,
    AcpRpcError,
    PiMcpToolBridge,
    AcpClient,
    AcpSessionManager,
    isInternalPiMcpToolCall,
    decidePermission,
    buildAcpSystemPromptAppend,
    buildPriorContextHandoff,
    extractSystemAndTools,
    createAntigravityStreamSimple,
    registerProviderOnRuntime,
    formatAcpModelList,
    getCachedCatalog,
    getCachedRuntimeModels,
    invalidateModelCache,
    invalidateStatusCache,
    discoverModels,
    isAvailable,
    acpHome,
    status,
    login,
    disconnect
};
