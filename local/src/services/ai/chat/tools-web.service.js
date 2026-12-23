'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const { t } = require('../../../utils/locale');

const MAX_FETCH_BYTES = 1_500_000;
const MAX_REDIRECTS = 4;

function isPrivateIp(ip) {
    if (!ip || typeof ip !== 'string') return true;
    const normalized = ip.replace(/^::ffff:/i, '');
    const family = net.isIP(normalized);
    if (!family) return true;
    if (family === 4) {
        const parts = normalized.split('.').map(Number);
        if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a >= 224) return true;
        return false;
    }
    const lower = normalized.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('ff')) return true;
    return false;
}

async function assertPublicUrl(rawUrl, lookupFn = (host, opts) => dns.lookup(host, opts)) {
    let url;
    try {
        url = new URL(String(rawUrl || '').trim());
    } catch {
        throw new Error('Geçersiz URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Yalnızca http ve https URL adreslerine izin verilir.');
    if (url.username || url.password) throw new Error('Kimlik bilgisi içeren URL adreslerine izin verilmez.');
    const host = url.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        throw new Error('Yerel veya iç ağ adreslerine erişilemez.');
    }
    if (net.isIP(host)) {
        if (isPrivateIp(host)) throw new Error('Özel veya yerel IP adreslerine erişilemez.');
        return url;
    }
    const records = await lookupFn(host, { all: true });
    if (!Array.isArray(records) || !records.length) throw new Error('Alan adı çözümlenemedi.');
    for (const rec of records) {
        if (isPrivateIp(rec?.address)) throw new Error('Hedef adres özel veya yerel bir IP adresine çözümleniyor.');
    }
    return url;
}

function decodeHtmlEntities(text) {
    return String(text || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function htmlToPlainText(html) {
    return decodeHtmlEntities(
        String(html || '')
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
            .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|br)>/gi, '\n')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')
    )
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

async function fetchPublicText(rawUrl, { signal, fetchFn = fetch, lookupFn, maxBytes = MAX_FETCH_BYTES, headers = {} } = {}) {
    let current = await assertPublicUrl(rawUrl, lookupFn);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const combinedSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
            : AbortSignal.timeout(12000);
        const response = await fetchFn(current.href, {
            method: 'GET',
            redirect: 'manual',
            signal: combinedSignal,
            headers: {
                'User-Agent': 'ReaderAssistant/1.0 (+https://localhost)',
                Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
                ...headers
            }
        });
        if (response.status >= 300 && response.status < 400) {
            const loc = response.headers.get('location');
            if (!loc) throw new Error('Geçersiz yönlendirme yanıtı.');
            current = await assertPublicUrl(new URL(loc, current).href, lookupFn);
            continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status} hatası.`);
        const reader = response.body?.getReader?.();
        let bytes = 0;
        const chunks = [];
        if (reader) {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > maxBytes) {
                    const keep = value.subarray(0, Math.max(0, value.byteLength - (bytes - maxBytes)));
                    if (keep.byteLength) chunks.push(keep);
                    await reader.cancel().catch(() => {});
                    break;
                }
                chunks.push(value);
            }
        } else {
            chunks.push(new Uint8Array(await response.arrayBuffer()).subarray(0, maxBytes));
        }
        const total = chunks.reduce((n, c) => n + c.byteLength, 0);
        const buf = Buffer.concat(chunks.map(c => Buffer.from(c)), total);
        return {
            url: current.href,
            contentType: response.headers.get('content-type') || '',
            body: buf.toString('utf8')
        };
    }
    throw new Error('Çok fazla yönlendirme.');
}

function parseDuckDuckGoHtml(html, limit = 6) {
    const results = [];
    const blocks = String(html || '').split(/class="result__body"|class="result\s+results_links/i).slice(1);
    for (const block of blocks) {
        const linkMatch = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ||
            block.match(/<a[^>]+href="([^"]+)"[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/i);
        if (!linkMatch) continue;
        let href = decodeHtmlEntities(linkMatch[1]);
        if (href.startsWith('//')) href = 'https:' + href;
        try {
            const parsed = new URL(href, 'https://html.duckduckgo.com');
            const uddg = parsed.searchParams.get('uddg');
            if (uddg && /^https?:\/\//i.test(uddg)) href = uddg;
            else if (!/^https?:\/\//i.test(href)) continue;
        } catch {
            continue;
        }
        const title = htmlToPlainText(linkMatch[2]).replace(/\s+/g, ' ').trim();
        const snipMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
        const snippet = snipMatch ? htmlToPlainText(snipMatch[1]).replace(/\s+/g, ' ').trim() : '';
        if (!title) continue;
        results.push({ title, url: href, snippet });
        if (results.length >= limit) break;
    }
    return results;
}

async function webSearch(query, { limit = 6, signal, fetchFn = fetch, lookupFn } = {}) {
    const cleanQuery = String(query || '').trim().slice(0, 400);
    if (!cleanQuery) return { query: cleanQuery, results: [] };
    const capped = Math.max(1, Math.min(10, Number(limit) || 6));

    if (process.env.BRAVE_API_KEY) {
        try {
            const url = 'https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(cleanQuery) + '&count=' + capped;
            const res = await fetchFn(url, {
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
                headers: { Accept: 'application/json', 'X-Subscription-Token': process.env.BRAVE_API_KEY }
            });
            if (res.ok) {
                const json = await res.json();
                const items = (json?.web?.results || []).slice(0, capped).map(r => ({
                    title: r.title || '',
                    url: r.url || '',
                    snippet: r.description || ''
                })).filter(r => r.url);
                if (items.length) return { query: cleanQuery, engine: 'brave', results: items };
            }
        } catch (err) {
            if (signal?.aborted) throw err;
        }
    }

    if (process.env.TAVILY_API_KEY) {
        try {
            const res = await fetchFn('https://api.tavily.com/search', {
                method: 'POST',
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ api_key: process.env.TAVILY_API_KEY, query: cleanQuery, max_results: capped })
            });
            if (res.ok) {
                const json = await res.json();
                const items = (json?.results || []).slice(0, capped).map(r => ({
                    title: r.title || '',
                    url: r.url || '',
                    snippet: String(r.content || '').slice(0, 400)
                })).filter(r => r.url);
                if (items.length) return { query: cleanQuery, engine: 'tavily', results: items };
            }
        } catch (err) {
            if (signal?.aborted) throw err;
        }
    }

    try {
        const ddgUrl = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(cleanQuery);
        const page = await fetchPublicText(ddgUrl, { signal, fetchFn, lookupFn });
        const parsed = parseDuckDuckGoHtml(page.body, capped);
        if (parsed.length) return { query: cleanQuery, engine: 'duckduckgo', results: parsed };
    } catch (err) {
        if (signal?.aborted) throw err;
    }

    const results = [];
    for (const lang of ['tr', 'en']) {
        if (results.length >= capped) break;
        try {
            const apiUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=${Math.min(4, capped)}&srsearch=${encodeURIComponent(cleanQuery)}`;
            const res = await fetchPublicText(apiUrl, { signal, fetchFn, lookupFn });
            const json = JSON.parse(res.body);
            for (const item of json?.query?.search || []) {
                results.push({
                    title: item.title,
                    url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(item.title || '').replace(/ /g, '_'))}`,
                    snippet: htmlToPlainText(item.snippet || '')
                });
                if (results.length >= capped) break;
            }
        } catch (err) {
            if (signal?.aborted) throw err;
        }
    }
    return { query: cleanQuery, engine: 'wikipedia', results };
}

async function webFetch(rawUrl, { maxChars = 12000, signal, fetchFn = fetch, lookupFn } = {}) {
    const cap = Math.max(500, Math.min(20000, Number(maxChars) || 12000));
    const res = await fetchPublicText(rawUrl, { signal, fetchFn, lookupFn });
    const text = /html|xml/i.test(res.contentType)
        ? htmlToPlainText(res.body)
        : String(res.body || '').trim();
    return {
        url: res.url,
        truncated: text.length > cap,
        text: text.slice(0, cap)
    };
}

function createWebTools({ Type, getContext, fetchFn, lookupFn }) {
    return [{
        name: 'web_search',
        label: 'Web Arama',
        description: 'Search the public web when external context or verification is useful. Results are external sources, not book evidence.',
        promptSnippet: 'Search the public web for external context',
        parameters: Type.Object({
            query: Type.String({ description: 'Arama sorgusu' }),
            limit: Type.Optional(Type.Number({ description: 'Maksimum sonuç sayısı (1-10)' }))
        }),
        async execute(_id, params) {
            const ctx = getContext();
            ctx?.signal?.throwIfAborted();
            const query = String(params?.query || '').trim();
            if (!query) return { content: [{ type: 'text', text: 'Arama sorgusu boş.' }], details: {} };
            ctx?.emit?.({ status: t('server.searchingWeb', { query }) });
            const res = await webSearch(query, { limit: params?.limit, signal: ctx?.signal, fetchFn, lookupFn });
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
                details: { engine: res.engine, count: res.results.length }
            };
        }
    }, {
        name: 'web_fetch',
        label: 'Web Sayfası Oku',
        description: 'Read a public HTTP/HTTPS page. Local/private network destinations are rejected. Web content is not book evidence.',
        promptSnippet: 'Read a public web page',
        parameters: Type.Object({
            url: Type.String({ description: 'Okunacak genel http/https URL adresi' }),
            maxChars: Type.Optional(Type.Number({ description: 'Karakter sınırı (varsayılan 12000)' }))
        }),
        async execute(_id, params) {
            const ctx = getContext();
            ctx?.signal?.throwIfAborted();
            const url = String(params?.url || '').trim();
            if (!url) return { content: [{ type: 'text', text: 'URL boş.' }], details: {} };
            ctx?.emit?.({ status: t('server.readingUrl', { url: url.slice(0, 48) }) });
            const res = await webFetch(url, { maxChars: params?.maxChars, signal: ctx?.signal, fetchFn, lookupFn });
            return {
                content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
                details: { url: res.url, truncated: res.truncated }
            };
        }
    }];
}

module.exports = { isPrivateIp, assertPublicUrl, fetchPublicText, webSearch, webFetch, htmlToPlainText, createWebTools };
