// Runtime configuration & Firebase Auth loader (single source for both Reader and Admin).

import { t } from '/frontend/src/i18n/index.js';

const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/10.8.1/';

export async function loadRuntime() {
    const response = await fetch('/api/runtime-config', { cache: 'no-store' });
    if (!response.ok) throw new Error(t('requests.runtime'));
    return response.json();
}

export async function loadAccounts() {
    let config = null;
    try {
        const response = await fetch('/api/firebase-config', { cache: 'no-store' });
        const data = response.ok ? await response.json() : null;
        if (data?.configured && data.apiKey) config = data;
    } catch {}
    try {
        if (config) {
            const [{ initializeApp }, sdk] = await Promise.all([
                import(/* @vite-ignore */ FIREBASE_SDK + 'firebase-app.js'),
                import(/* @vite-ignore */ FIREBASE_SDK + 'firebase-auth.js')
            ]);
            return { sdk, auth: sdk.getAuth(initializeApp(config)) };
        }
        const local = await import(/* @vite-ignore */ '/firebase-config.js');
        return local?.auth
            ? { sdk: await import(/* @vite-ignore */ FIREBASE_SDK + 'firebase-auth.js'), auth: local.auth }
            : null;
    } catch (error) {
        if (config) console.warn('Firebase SDK başlatılamadı:', error.message);
        return null;
    }
}
