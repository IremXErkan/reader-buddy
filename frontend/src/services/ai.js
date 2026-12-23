// RESTful AI service (Pi accounts, persistent chats, book wikis, library atlas & Obsidian vault).

import { t } from '/frontend/src/i18n/index.js';
import { JSON_HEADERS, readJson, responseError, readNdjson } from './api.js';

const AI_HEADERS = { 'X-Reader-AI': '1' };

export function createAiService({ api }) {
    async function accounts(signal) {
        const response = await api.authFetch('/api/ai/accounts', {
            signal,
            cache: 'no-store',
            headers: AI_HEADERS
        });
        return readJson(response, t('requests.accounts'));
    }

    async function* send(provider, action, body, signal) {
        let url = '/api/ai/' + provider + '/' + action;
        let method = 'POST';
        let payload = body;
        if (provider === 'library' && action === 'versions') {
            method = 'GET';
            payload = undefined;
        } else if (provider === 'library' && (action === 'version' || action === 'version-delete')) {
            if (!body?.versionId) throw new Error(t('requests.mapVersion'));
            url = '/api/ai/library/versions/' + encodeURIComponent(body.versionId);
            method = action === 'version-delete' ? 'DELETE' : 'GET';
            payload = undefined;
        }
        const response = await api.authFetch(url, {
            method,
            headers: payload !== undefined ? { ...JSON_HEADERS, ...AI_HEADERS } : AI_HEADERS,
            ...(method === 'GET' ? { cache: 'no-store' } : {}),
            signal,
            ...(payload !== undefined ? { body: JSON.stringify(payload) } : {})
        });
        if (!response.ok) throw await responseError(response, t('requests.action'));
        if (['wiki', 'library', 'chats'].includes(provider) || ['disconnect', 'confirm', 'switch'].includes(action)) {
            yield await response.json();
            return;
        }
        yield* readNdjson(response, t('requests.interrupted'));
    }

    async function download(url, fileName) {
        const response = await api.authFetch(url, { cache: 'no-store', headers: AI_HEADERS });
        if (!response.ok) throw await responseError(response, t('requests.download'));
        const href = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = href;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(href), 60000);
    }

    const jsonAt = (base, failed) => async (path, { method = 'GET', body } = {}) => readJson(await api.authFetch(base + path, {
        method,
        headers: body ? { ...JSON_HEADERS, ...AI_HEADERS } : AI_HEADERS,
        ...(body ? { body: JSON.stringify(body) } : { cache: 'no-store' })
    }), t(failed));

    const character = jsonAt('/api/ai/characters', 'requests.character');
    const characters = {
        list: ({ bookId, spoilerMode }) => character('?' + new URLSearchParams({ bookId, spoilerMode })),
        art: (id, style) => character('/' + encodeURIComponent(id) + '/art/' + style),
        draw: body => character('/drawing', { method: 'POST', body }),
        drawing: () => character('/drawing'),
        update: (id, body) => character('/' + encodeURIComponent(id), { method: 'PATCH', body })
    };

    // Pages and pictures of the book wikis and what a reader has put right in them; all of it is done in the background.
    const wiki = jsonAt('/api/ai/wikis', 'requests.wikiWork');
    const pictureAt = (bookId, title) => '/' + encodeURIComponent(bookId) + '/pictures' + (title ? '?' + new URLSearchParams({ title }) : '');
    const wikiPages = {
        work: () => wiki('/work'),
        write: (bookId, body) => wiki('/' + encodeURIComponent(bookId) + '/pages', { method: 'POST', body }),
        stop: () => wiki('/work', { method: 'DELETE' }),
        draw: (bookId, body) => wiki(pictureAt(bookId), { method: 'POST', body }),
        removePicture: (bookId, title) => wiki(pictureAt(bookId, title), { method: 'DELETE' }),
        remark: (bookId, body) => wiki('/' + encodeURIComponent(bookId) + '/remarks', { method: 'POST', body }),
        dropRemark: () => wiki('/remark', { method: 'DELETE' }),
        async picture(bookId, title) {
            const response = await api.authFetch('/api/ai/wikis' + pictureAt(bookId, title), { headers: AI_HEADERS });
            if (!response.ok) throw await responseError(response, t('requests.picture'));
            return response.blob();
        }
    };

    // What the app asks a model in the background, to watch and to ask on.
    const call = jsonAt('/api/ai/calls', 'requests.calls');
    const calls = {
        list: async () => (await call('')).calls,
        ask: (id, text) => call('/' + encodeURIComponent(id) + '/ask', { method: 'POST', body: { text } }),
        async* follow(id, signal) {
            const response = await api.authFetch('/api/ai/calls/' + encodeURIComponent(id), { signal, cache: 'no-store', headers: AI_HEADERS });
            if (!response.ok) throw await responseError(response, t('requests.calls'));
            yield* readNdjson(response);
        }
    };

    return { accounts, send, download, characters, wikiPages, calls };
}
