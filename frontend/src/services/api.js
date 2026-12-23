// Unified HTTP, Bearer token, asset-cookie, and NDJSON streaming client for Reader REST APIs.

import { getLocale, t } from '/frontend/src/i18n/index.js';

export const JSON_HEADERS = { 'Content-Type': 'application/json' };

export async function readJson(response, fallbackMessage) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw Object.assign(new Error(data.error || `${fallbackMessage} (${response.status})`), {
            status: response.status,
            body: data
        });
    }
    return data;
}

export async function responseError(response, fallbackMessage) {
    const data = await response.json().catch(() => ({}));
    return Object.assign(new Error(data.error || `${fallbackMessage} (${response.status})`), {
        status: response.status,
        body: data
    });
}

export async function* readNdjson(response, fallbackMessage = t('requests.interrupted')) {
    if (!response.body) throw new Error(fallbackMessage);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += value;
            let nl = buffer.indexOf('\n');
            while (nl !== -1) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (line) {
                    const event = JSON.parse(line);
                    if (event?.error) throw Object.assign(new Error(event.error), { limited: !!event.limited });
                    yield event;
                }
                nl = buffer.indexOf('\n');
            }
        }
        const tail = buffer.trim();
        if (tail) {
            const event = JSON.parse(tail);
            if (event?.error) throw Object.assign(new Error(event.error), { limited: !!event.limited });
            yield event;
        }
    } finally {
        reader.releaseLock();
    }
}

export function createApiClient({
    getToken,
    getUser = () => null,
    mode = 'local',
    onUnauthorized = null,
    onAccountDisabled = null
}) {
    let assetSession = { user: null, until: 0, request: null };

    async function authFetch(url, options = {}) {
        options.signal?.throwIfAborted();
        const sameOrigin = new URL(url, window.location.href).origin === window.location.origin;
        const token = sameOrigin ? await getToken() : null;
        options.signal?.throwIfAborted();
        const headers = new Headers(options.headers || {});
        if (sameOrigin) headers.set('X-Reader-Language', getLocale());
        if (token) headers.set('Authorization', 'Bearer ' + token);
        else if (!sameOrigin) headers.delete('Authorization');
        const response = await fetch(url, { ...options, headers });
        const user = getUser();
        if (response.status === 401 && user && sameOrigin) {
            await onUnauthorized?.();
            throw new Error(t('requests.sessionExpired'));
        }
        if (response.status === 403 && user && sameOrigin) {
            const body = await response.clone().json().catch(() => null);
            if (body?.code === 'account-disabled') {
                await onAccountDisabled?.(body.error);
                throw new Error(body.error);
            }
        }
        return response;
    }

    async function requestJson(url, options = {}, fallback = t('requests.failed')) {
        const response = await authFetch(url, { cache: 'no-store', ...options });
        return readJson(response, fallback);
    }

    async function assetToken() {
        const token = await getToken();
        if (!token || mode !== 'vps') return token;
        const user = getUser();
        if (assetSession.user === user && Date.now() < assetSession.until - 10 * 60 * 1000) return null;
        if (assetSession.user !== user || !assetSession.request) {
            const request = fetch('/api/auth/asset-session', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + token }
            })
                .then(response => (response.ok ? response.json() : null))
                .then(body => {
                    if (assetSession.request === request) {
                        assetSession = body
                            ? { user, until: body.expiresAt, request: null }
                            : { user: null, until: 0, request: null };
                    }
                    return Boolean(body);
                }, () => {
                    if (assetSession.request === request) assetSession.request = null;
                    return false;
                });
            assetSession = { user, until: 0, request };
        }
        return (await assetSession.request) ? null : token;
    }

    function endAssetSession() {
        if (!assetSession.user) return;
        assetSession = { user: null, until: 0, request: null };
        fetch('/api/auth/asset-session', { method: 'DELETE' }).catch(() => {});
    }

    function authenticatedAsset(url, token) {
        if (!token) return url;
        const asset = new URL(url, window.location.href);
        if (asset.origin !== window.location.origin) return url;
        const protectedEpub = /^\/api\/books\/[^/]+\/epub\//.test(asset.pathname);
        if (!protectedEpub && !(mode === 'vps' && asset.pathname.startsWith('/uploads/'))) return url;
        asset.searchParams.set('token', token);
        return asset.pathname + asset.search + asset.hash;
    }

    return {
        authFetch,
        requestJson,
        getToken,
        assetToken,
        endAssetSession,
        authenticatedAsset
    };
}
