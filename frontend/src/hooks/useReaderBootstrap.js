// React lifecycle hook that boots the shared reader-core engine inside the React shell
// and wires it to our RESTful frontend services (books, AI, speech, auth, PDF text-layer).

import { useEffect, useRef } from 'react';
import { t } from '/frontend/src/i18n/index.js';
import { startReaderApp } from '/reader-core/reader-app.js';
import { createServerBookResources } from '/reader-core/server-reader.js';
import { createSpeechClient } from '/reader-core/speech-client.js';
import { createApiClient } from '../services/api.js';
import { loadAccounts, loadRuntime } from '../services/auth.js';
import { createBooksService } from '../services/books.js';
import { createAiService } from '../services/ai.js';
import { createServerPdfText } from '../services/pdfTextPanel.js';

export function useReaderBootstrap(enabled = true) {
    const bootedRef = useRef(false);

    useEffect(() => {
        if (!enabled || bootedRef.current) return;
        bootedRef.current = true;

        let cancelled = false;
        let currentUser = null;
        let accounts = null;
        let reader = null;

        async function boot() {
            const runtime = await loadRuntime().catch(() => ({ mode: 'local', speech: false }));
            if (cancelled) return;
            accounts = runtime.authEnabled === false ? null : await loadAccounts();
            if (cancelled) return;

            const api = createApiClient({
                mode: runtime.mode,
                getUser: () => currentUser,
                async getToken() {
                    if (!accounts || !currentUser) return null;
                    try { return await currentUser.getIdToken(); } catch { return null; }
                },
                onUnauthorized: async () => {
                    if (accounts) await accounts.sdk.signOut(accounts.auth);
                },
                onAccountDisabled: async message => {
                    if (accounts) await accounts.sdk.signOut(accounts.auth);
                    reader?.showAuthError(message);
                }
            });

            const booksService = createBooksService({
                api,
                getUser: () => currentUser
            });
            const aiService = createAiService({ api });

            const [chatMod, wikiMod, callsMod] = runtime.personalAI
                ? await Promise.all([
                    import('/reader-core/reader-chat.js'),
                    import('/reader-core/reader-wiki.js'),
                    import('/reader-core/reader-calls.js')
                ])
                : [];
            if (cancelled) return;

            const adminLink = document.getElementById('admin-link');
            let adminCheck = 0;
            async function updateAdminLink() {
                if (!adminLink) return;
                const check = ++adminCheck;
                if (accounts && !currentUser) {
                    adminLink.hidden = true;
                    return;
                }
                try {
                    const response = await api.authFetch('/api/admin/me', { cache: 'no-store' });
                    const me = response.ok ? await response.json() : null;
                    if (check === adminCheck) adminLink.hidden = !me?.admin;
                } catch {
                    if (check === adminCheck) adminLink.hidden = true;
                }
            }

            reader = startReaderApp({
                mode: runtime.mode,
                createChat: chatMod && (options => chatMod.createReaderChat({ ...aiService, ...options })),
                createWiki: wikiMod && (options => wikiMod.createReaderWiki({ ...aiService, markFinished: booksService.markFinished, ...options })),
                createCalls: callsMod && (() => callsMod.createReaderCalls({ service: aiService.calls })),
                auth: accounts && {
                    onChange: callback => accounts.sdk.onAuthStateChanged(accounts.auth, user => {
                        if (user !== currentUser) api.endAssetSession();
                        currentUser = user;
                        callback(user);
                        void updateAdminLink();
                    }),
                    signIn: (email, password) => accounts.sdk.signInWithEmailAndPassword(accounts.auth, email, password),
                    signUp: (email, password) => accounts.sdk.createUserWithEmailAndPassword(accounts.auth, email, password),
                    signOut: () => accounts.sdk.signOut(accounts.auth)
                },
                ownerKey: () => currentUser?.uid ?? (accounts ? null : 'local_user'),
                userLabel: () => currentUser?.email || t('common.user'),
                listBooks: booksService.listBooks,
                classifyLibrary: booksService.classifyLibrary,
                listShelves: booksService.listShelves,
                createShelf: booksService.createShelf,
                deleteShelf: booksService.deleteShelf,
                loadOrder: booksService.loadOrder,
                saveOrder: booksService.saveOrder,
                loadBook: booksService.loadBook,
                removeBook: booksService.removeBook,
                speech: runtime.speech === false ? null : createSpeechClient(api.authFetch),
                search: booksService.search,
                updateBook: booksService.updateBook,
                saveProgress: booksService.saveProgress,
                resetProgress: booksService.resetProgress,
                saveBookmark: booksService.saveBookmark,
                listLibraryNotes: booksService.listLibraryNotes,
                listNotes: booksService.listNotes,
                createNote: booksService.createNote,
                updateNote: booksService.updateNote,
                deleteNote: booksService.deleteNote,
                textLayer: booksService.textLayer,
                progressDelay: 400,
                assetUrl: async url => api.authenticatedAsset(url, await api.assetToken()),
                uploadBook: booksService.uploadBook,
                openResources: (book, signal) => createServerBookResources(book, {
                    signal,
                    request: api.authFetch,
                    assetUrl: async url => api.authenticatedAsset(url, await api.assetToken())
                }),
                fetchHtml: booksService.fetchHtml,
                openPdf: booksService.openPdf,
                createPdfText: openBook => createServerPdfText(openBook, {
                    mode: runtime.mode,
                    request: api.authFetch,
                    assetUrl: api.authenticatedAsset,
                    authToken: api.assetToken
                })
            });

            if (!accounts) void updateAdminLink();
        }

        void boot();

        return () => {
            cancelled = true;
        };
    }, [enabled]);
}
