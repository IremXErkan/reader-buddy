'use strict';
// Antigravity ACP transport layer: JSON-RPC over stdio (AcpRpcConnection),
// loopback HTTP MCP bridge exposing Reader Pi tools (PiMcpToolBridge),
// and isolated `agy acp` process lifecycle manager (AcpClient).

const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { agyExecutable, isolatedEnv } = require('./agy-cli.service');
const { httpError } = require('../../../utils/http-error');
const { t } = require('../../../utils/locale');

const ACP_PROVIDER_ID = 'antigravity';
const ACP_API_ID = 'antigravity-acp';
const ACP_AUTH_SENTINEL = 'antigravity-acp';
const ACP_BRIDGE_NAME = 'pi';
const DEFAULT_PROTOCOL_VERSION = 1;
const CONTROL_TIMEOUT_MS = 20000;
const TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 1500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_HANDOFF_CHARS = 12000;
const MAX_HANDOFF_MSG_CHARS = 1500;
const TOOL_BATCH_COALESCE_MS = 35;
// `agy` cuts what it is given in one turn at about 192,000 bytes, whatever the model can hold and however many
// blocks or attachments it comes in (measured with 1.5.28).
const MAX_TURN_BYTES = 180000;

const DEFAULT_ACP_CONTEXT_WINDOW = 1000000;
const DEFAULT_ACP_MAX_TOKENS = 65536;

function buildAcpRuntimeModel(entry) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    const name = (typeof entry === 'object' && entry?.name) ? entry.name : id;
    return {
        id,
        name,
        reasoning: typeof entry === 'object' && typeof entry?.reasoning === 'boolean' ? entry.reasoning : true,
        input: ['text'],
        contextWindow: (typeof entry === 'object' && Number.isFinite(entry?.contextWindow) && entry.contextWindow > 0)
            ? entry.contextWindow
            : DEFAULT_ACP_CONTEXT_WINDOW,
        maxTokens: (typeof entry === 'object' && Number.isFinite(entry?.maxTokens) && entry.maxTokens > 0)
            ? entry.maxTokens
            : DEFAULT_ACP_MAX_TOKENS,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
}

// Minimal fallback only used when `agy acp` cannot be probed; live sessions register discovered models.
const ACP_MODELS = [
    buildAcpRuntimeModel({ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }),
    buildAcpRuntimeModel({ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }),
    buildAcpRuntimeModel({ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' })
];

const isRecord = v => !!v && typeof v === 'object' && !Array.isArray(v);
const sanitizeText = v => String(v ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

/** The end of the longest piece of `text` from `start` that fits in `bytes`, after a line break when there is a late one. */
function pieceEnd(text, start, bytes) {
    let end = start, size = 0;
    while (end < text.length) {
        const char = String.fromCodePoint(text.codePointAt(end));
        size += Buffer.byteLength(char);
        if (size > bytes) break;
        end += char.length;
    }
    if (end === text.length) return end;
    const line = text.lastIndexOf('\n', end - 1) + 1;
    return line > start + (end - start) / 2 ? line : end;
}

/** The blocks of one message as the turns that carry it whole. A message that fits stays as it is; a longer one is
 *  told in parts, and only the last part asks for the answer. */
function turnsOfPrompt(blocks, maxBytes = MAX_TURN_BYTES) {
    const sizeOf = block => (block.type === 'text' ? Buffer.byteLength(block.text) : 0);
    if (blocks.reduce((sum, block) => sum + sizeOf(block), 0) <= maxBytes) return [blocks];
    const turns = [[]];
    let left = maxBytes;
    for (const block of blocks) {
        if (block.type !== 'text') { turns.at(-1).push(block); continue; }
        for (let at = 0; at < block.text.length;) {
            if (left < 4) { turns.push([]); left = maxBytes; }
            const end = pieceEnd(block.text, at, left), text = block.text.slice(at, end);
            turns.at(-1).push({ type: 'text', text });
            left = end < block.text.length ? 0 : left - Buffer.byteLength(text);
            at = end;
        }
    }
    return turns.map((turn, i) => [{
        type: 'text',
        text: i < turns.length - 1
            ? `[Part ${i + 1} of ${turns.length} of one long message. Do not act on it yet and use no tool. Answer only: OK]`
            : `[Part ${i + 1} of ${turns.length}, the last one. The parts are one message: now answer it as a whole.]`
    }, ...turn]);
}

function redactText(text) {
    return String(text || '')
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
}

function safeTokenEquals(expected, actual) {
    const a = Buffer.from(String(expected || ''), 'utf8');
    const b = Buffer.from(String(actual || ''), 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', chunk => {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            total += buf.byteLength;
            if (total > MAX_BODY_BYTES) {
                reject(new Error('MCP request body too large'));
                req.destroy();
                return;
            }
            chunks.push(buf);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function toJsonSchema(parameters) {
    if (isRecord(parameters)) {
        const schema = { ...parameters };
        if (!schema.type) schema.type = 'object';
        if (!isRecord(schema.properties)) schema.properties = {};
        return schema;
    }
    return { type: 'object', properties: {} };
}

class AcpRpcError extends Error {
    constructor(code, message, data) {
        super(message);
        this.name = 'AcpRpcError';
        this.code = code;
        this.data = data;
    }
}

class AcpRpcConnection {
    constructor(input, output, { onMalformedLine } = {}) {
        this.input = input;
        this.output = output;
        this.onMalformedLine = onMalformedLine;
        this.pending = new Map();
        this.notificationHandlers = new Map();
        this.requestHandlers = new Map();
        this.nextId = 1;
        this.buffer = '';
        this.closed = false;
        this.closeError = null;
        this._onData = chunk => {
            this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            let nl = this.buffer.indexOf('\n');
            while (nl !== -1) {
                const line = this.buffer.slice(0, nl).replace(/\r$/, '');
                this.buffer = this.buffer.slice(nl + 1);
                if (line.trim()) this._processLine(line);
                nl = this.buffer.indexOf('\n');
            }
        };
        this._onEnd = () => this.close(new Error('ACP stream ended'));
        input.on('data', this._onData);
        input.once('end', this._onEnd);
        input.once('error', err => this.close(err));
    }

    get isClosed() { return this.closed; }

    onNotification(method, handler) {
        let set = this.notificationHandlers.get(method);
        if (!set) {
            set = new Set();
            this.notificationHandlers.set(method, set);
        }
        set.add(handler);
        return () => set.delete(handler);
    }

    onRequest(method, handler) {
        this.requestHandlers.set(method, handler);
    }

    request(method, params, { signal, timeoutMs } = {}) {
        if (this.closed) return Promise.reject(this.closeError || new Error('ACP connection closed'));
        if (signal?.aborted) return Promise.reject(new Error('Antigravity ACP request aborted'));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const entry = { resolve, reject, signal };
            const cleanup = () => {
                if (entry.timer) clearTimeout(entry.timer);
                if (entry.onAbort && signal) signal.removeEventListener('abort', entry.onAbort);
            };
            if (timeoutMs && timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    if (!this.pending.delete(id)) return;
                    cleanup();
                    reject(new Error(`ACP request timed out: ${method}`));
                }, timeoutMs);
            }
            if (signal) {
                entry.onAbort = () => {
                    if (!this.pending.delete(id)) return;
                    cleanup();
                    reject(new Error('Antigravity ACP request aborted'));
                };
                signal.addEventListener('abort', entry.onAbort, { once: true });
            }
            this.pending.set(id, {
                resolve: val => { cleanup(); resolve(val); },
                reject: err => { cleanup(); reject(err); }
            });
            try {
                this._write({ jsonrpc: '2.0', id, method, params });
            } catch (err) {
                if (this.pending.delete(id)) cleanup();
                reject(err);
            }
        });
    }

    notify(method, params) {
        if (this.closed) return;
        try { this._write({ jsonrpc: '2.0', method, params }); } catch {}
    }

    close(error) {
        if (this.closed) return;
        this.closed = true;
        this.closeError = error || new Error('ACP connection closed');
        this.input.off('data', this._onData);
        this.input.off('end', this._onEnd);
        for (const [id, entry] of this.pending) {
            this.pending.delete(id);
            entry.reject(this.closeError);
        }
    }

    _write(msg) {
        if (this.closed || !this.output.writable) throw new Error('ACP stream not writable');
        this.output.write(JSON.stringify(msg) + '\n');
    }

    _processLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            this.onMalformedLine?.(line);
            return;
        }
        if (!isRecord(msg)) return;

        if ('id' in msg && msg.id != null && !('method' in msg)) {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            this.pending.delete(msg.id);
            if (isRecord(msg.error)) {
                entry.reject(new AcpRpcError(
                    Number(msg.error.code) || -32000,
                    typeof msg.error.message === 'string' ? msg.error.message : 'ACP error',
                    msg.error.data
                ));
            } else {
                entry.resolve(msg.result);
            }
            return;
        }

        if (typeof msg.method === 'string') {
            if ('id' in msg && msg.id != null) {
                const handler = this.requestHandlers.get(msg.method);
                if (!handler) {
                    try { this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported method: ${msg.method}` } }); } catch {}
                    return;
                }
                Promise.resolve(handler(msg.params))
                    .then(result => {
                        if (!this.closed) this._write({ jsonrpc: '2.0', id: msg.id, result });
                    })
                    .catch(err => {
                        if (!this.closed) this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: err?.message || String(err) } });
                    });
                return;
            }
            const handlers = this.notificationHandlers.get(msg.method);
            if (handlers) {
                for (const fn of handlers) {
                    try { fn(msg.params); } catch {}
                }
            }
        }
    }
}

class PiMcpToolBridge {
    constructor(serverName = ACP_BRIDGE_NAME) {
        this.serverName = serverName;
        this.token = randomBytes(24).toString('hex');
        this.server = null;
        this.port = null;
        this.tools = [];
        this.callHandler = null;
        this.nextCallSeq = 1;
        this.pendingCalls = new Map();
    }

    get name() { return this.serverName; }
    get isRunning() { return !!(this.server && this.port != null); }
    get url() { return this.port != null ? `http://127.0.0.1:${this.port}/mcp` : undefined; }
    get currentTools() { return this.tools; }

    setTools(tools) { this.tools = [...(tools || [])]; }
    setToolCallHandler(handler) { this.callHandler = handler || null; }

    getAcpServerConfig() {
        if (!this.url) return null;
        return {
            type: 'http',
            name: this.serverName,
            url: this.url,
            headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }]
        };
    }

    async start() {
        if (this.server && this.port != null) return this.url;
        const srv = http.createServer((req, res) => {
            void this._handleRequest(req, res);
        });
        await new Promise((resolve, reject) => {
            srv.once('error', reject);
            srv.listen(0, '127.0.0.1', () => {
                srv.off('error', reject);
                resolve();
            });
        });
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
            await new Promise(resolve => srv.close(() => resolve()));
            throw new Error('Failed to bind local Pi MCP bridge port');
        }
        this.server = srv;
        this.port = addr.port;
        return this.url;
    }

    rejectAllPending(error) {
        const err = error || new Error('ACP turn cancelled');
        for (const [id, pending] of this.pendingCalls) {
            this.pendingCalls.delete(id);
            pending.reject(err);
        }
    }

    async stop() {
        this.rejectAllPending(new Error('Pi MCP bridge stopped'));
        const srv = this.server;
        this.server = null;
        this.port = null;
        if (!srv) return;
        await new Promise(resolve => {
            const t = setTimeout(resolve, 1000);
            srv.close(() => { clearTimeout(t); resolve(); });
        });
    }

    async _handleRequest(req, res) {
        const pathname = String(req.url || '/').split('?')[0];
        if (pathname !== '/mcp') {
            res.writeHead(404).end();
            return;
        }
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (!safeTokenEquals(this.token, token)) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
        }
        if (req.method === 'DELETE') {
            res.writeHead(200).end();
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405).end();
            return;
        }

        let raw;
        try {
            raw = await readJsonBody(req);
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message || 'Bad request' }));
            return;
        }
        let parsed;
        try {
            parsed = raw ? JSON.parse(raw) : {};
        } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
            return;
        }
        if (!isRecord(parsed)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }));
            return;
        }

        const id = typeof parsed.id === 'number' || typeof parsed.id === 'string' ? parsed.id : undefined;
        const method = typeof parsed.method === 'string' ? parsed.method : '';
        const params = isRecord(parsed.params) ? parsed.params : {};
        if (id === undefined) {
            res.writeHead(202).end();
            return;
        }

        const sendResult = result => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        };
        const sendError = (code, message) => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
        };

        if (method === 'initialize') {
            sendResult({
                protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'reader-pi-tools', version: '1.0.0' },
                instructions: 'Reader native tools live on the MCP server named "pi". Use call_mcp_tool(ServerName="pi", ToolName=...) for book_search, book_read, book_toc, book_catalog, grep, read, ls, web_search, web_fetch, and connected MCP tools.'
            });
            return;
        }
        if (method === 'ping' || method === 'server/discover') {
            sendResult({});
            return;
        }
        if (method === 'tools/list') {
            sendResult({
                tools: this.tools.map(t => ({
                    name: t.name,
                    description: t.description || `Reader tool: ${t.name}`,
                    inputSchema: toJsonSchema(t.parameters)
                }))
            });
            return;
        }
        if (method === 'tools/call') {
            const toolName = typeof params.name === 'string' ? params.name : '';
            const args = isRecord(params.arguments) ? params.arguments : {};
            if (!toolName) return sendError(-32602, 'Missing tool name');
            if (!this.callHandler) {
                sendResult({ content: [{ type: 'text', text: `Pi tool bridge is not active for "${toolName}".` }], isError: true });
                return;
            }
            const callId = `pi_acp_call_${this.nextCallSeq++}`;
            try {
                const result = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                        this.pendingCalls.delete(callId);
                        reject(new Error(`Pi tool "${toolName}" timed out`));
                    }, TOOL_CALL_TIMEOUT_MS);
                    const entry = {
                        id: callId,
                        name: toolName,
                        arguments: args,
                        resolve: val => { clearTimeout(timer); this.pendingCalls.delete(callId); resolve(val); },
                        reject: err => { clearTimeout(timer); this.pendingCalls.delete(callId); reject(err); }
                    };
                    req.once('close', () => {
                        if (!res.writableEnded && this.pendingCalls.has(callId)) {
                            entry.reject(new Error(`ACP client disconnected during tool "${toolName}"`));
                        }
                    });
                    this.pendingCalls.set(callId, entry);
                    this.callHandler(entry);
                });
                sendResult(result);
            } catch (err) {
                sendResult({ content: [{ type: 'text', text: err?.message || String(err) }], isError: true });
            }
            return;
        }

        sendError(-32601, `Unsupported MCP method: ${method}`);
    }
}

class AcpClient {
    constructor(options = {}) {
        this.options = options;
        this.child = null;
        this.rpc = null;
        this.initResult = null;
        this.stderrLines = [];
        this.updateListeners = new Set();
        this.permissionHandler = null;
        this.startPromise = null;
    }

    get isAlive() {
        return !!(this.child && this.child.exitCode === null && this.child.signalCode === null && this.rpc && !this.rpc.isClosed);
    }

    get stderrTail() { return this.stderrLines.join('\n'); }

    setPermissionHandler(handler) { this.permissionHandler = handler || null; }

    onSessionUpdate(handler) {
        this.updateListeners.add(handler);
        return () => this.updateListeners.delete(handler);
    }

    async start(signal) {
        if (this.isAlive && this.initResult) return this.initResult;
        if (this.startPromise) return this.startPromise;
        this.startPromise = this._spawnAndInit(signal).finally(() => { this.startPromise = null; });
        return this.startPromise;
    }

    async newSession(params, signal) {
        return this._rpc().request('session/new', params, { signal, timeoutMs: CONTROL_TIMEOUT_MS });
    }

    async setConfigOption(sessionId, configId, value, signal) {
        return this._rpc().request('session/set_config_option', { sessionId, configId, value }, { signal, timeoutMs: CONTROL_TIMEOUT_MS });
    }

    async setModel(sessionId, modelId, signal) {
        await this._rpc().request('session/set_model', { sessionId, modelId }, { signal, timeoutMs: CONTROL_TIMEOUT_MS });
    }

    async prompt(params, signal) {
        return this._rpc().request('session/prompt', params, { signal });
    }

    cancel(sessionId) {
        if (this.rpc && !this.rpc.isClosed) this.rpc.notify('session/cancel', { sessionId });
    }

    async closeSession(sessionId) {
        if (!this.rpc || this.rpc.isClosed) return;
        try { await this.rpc.request('session/close', { sessionId }, { timeoutMs: 2500 }); } catch {}
    }

    async stop() {
        const child = this.child;
        const rpc = this.rpc;
        this.child = null;
        this.rpc = null;
        this.initResult = null;
        rpc?.close(new Error('ACP client stopped'));
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        await new Promise(resolve => {
            let doneFlag = false;
            const done = () => {
                if (doneFlag) return;
                doneFlag = true;
                clearTimeout(timer);
                resolve();
            };
            child.once('exit', done);
            child.once('close', done);
            const hardKill = () => {
                if (process.platform === 'win32' && child.pid) {
                    spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
                        ['/pid', String(child.pid), '/t', '/f'],
                        { windowsHide: true, stdio: 'ignore' }).on('error', () => { try { child.kill('SIGKILL'); } catch {} });
                } else {
                    try { child.kill('SIGKILL'); } catch {}
                }
            };
            try { child.stdin?.end(); child.kill('SIGTERM'); } catch { done(); return; }
            const timer = setTimeout(() => { hardKill(); done(); }, STOP_GRACE_MS);
        });
    }

    _rpc() {
        if (!this.rpc || !this.isAlive) throw new Error('Antigravity ACP server is not running');
        return this.rpc;
    }

    async _spawnAndInit(signal) {
        const cmd = this.options.command || agyExecutable();
        if (!cmd || !cmd.length) {
            throw httpError(503, t('server.noAgy'));
        }
        const [bin, ...prefix] = cmd;
        const agyHome = this.options.agyHome;
        const env = this.options.env || (agyHome ? isolatedEnv(agyHome) : { ...process.env });
        const geminiDir = agyHome ? path.join(agyHome, '.gemini') : undefined;
        const args = this.options.args || [
            ...prefix,
            'acp',
            '--stdio',
            '--sandbox',
            '--disable-telemetry',
            ...(geminiDir ? ['--gemini-dir', geminiDir] : []),
            '--app-data-dir',
            'antigravity-cli'
        ];
        const child = spawn(bin, args, {
            cwd: this.options.cwd || process.cwd(),
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            shell: false
        });
        if (!child.stdin || !child.stdout || !child.stderr) {
            try { child.kill('SIGKILL'); } catch {}
            throw new Error('Failed to open stdio pipes for Antigravity ACP server');
        }
        this.child = child;
        this.stderrLines.length = 0;

        let stderrBuf = '';
        child.stderr.on('data', chunk => {
            stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            let nl = stderrBuf.indexOf('\n');
            while (nl !== -1) {
                const line = redactText(stderrBuf.slice(0, nl).replace(/\r$/, ''));
                stderrBuf = stderrBuf.slice(nl + 1);
                if (line.trim()) {
                    this.stderrLines.push(line);
                    if (this.stderrLines.length > 40) this.stderrLines.shift();
                }
                nl = stderrBuf.indexOf('\n');
            }
        });

        const rpc = new AcpRpcConnection(child.stdout, child.stdin, {
            onMalformedLine: line => {
                this.stderrLines.push('[stdout] ' + redactText(line));
                if (this.stderrLines.length > 40) this.stderrLines.shift();
            }
        });
        this.rpc = rpc;

        rpc.onNotification('session/update', params => {
            if (!isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) return;
            for (const fn of this.updateListeners) fn(params);
        });
        rpc.onRequest('session/request_permission', async params => {
            if (!isRecord(params) || typeof params.sessionId !== 'string' || !this.permissionHandler) {
                return { outcome: { outcome: 'cancelled' } };
            }
            return this.permissionHandler(params);
        });

        const spawnErr = new Promise((_, reject) => {
            child.once('error', err => {
                rpc.close(err);
                reject(new Error(t('server.acpNotStarted', { error: err.message })));
            });
        });
        child.once('exit', (code, sig) => {
            const detail = this.stderrTail ? `: ${this.stderrTail.slice(-300)}` : '';
            const err = new Error(t('server.acpEnded', { code: code ?? 'null', signal: sig ?? 'null' }) + detail);
            if (this.child === child) {
                this.child = null;
                this.initResult = null;
            }
            rpc.close(err);
            this.options.onExit?.({ code, signal: sig });
        });

        try {
            const res = await Promise.race([
                rpc.request('initialize', {
                    protocolVersion: DEFAULT_PROTOCOL_VERSION,
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                    clientInfo: { name: 'reader-pi-acp', version: '1.0.0' }
                }, { signal, timeoutMs: CONTROL_TIMEOUT_MS }),
                spawnErr
            ]);
            this.initResult = res;
            return res;
        } catch (err) {
            await this.stop();
            throw err;
        }
    }
}

module.exports = {
    ACP_PROVIDER_ID,
    ACP_API_ID,
    ACP_AUTH_SENTINEL,
    ACP_BRIDGE_NAME,
    ACP_MODELS,
    buildAcpRuntimeModel,
    MAX_HANDOFF_CHARS,
    MAX_HANDOFF_MSG_CHARS,
    TOOL_BATCH_COALESCE_MS,
    MAX_TURN_BYTES,
    turnsOfPrompt,
    isRecord,
    sanitizeText,
    redactText,
    AcpRpcError,
    AcpRpcConnection,
    PiMcpToolBridge,
    AcpClient
};
