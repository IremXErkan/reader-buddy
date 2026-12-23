// The Reader server the extension reads with (its TTS API) and the account signed in there: the reader's own Firebase
// accounts, through Firebase's REST API (a Manifest V3 extension runs no SDK from outside it). Kept in the extension's
// storage as `server`: { url, apiKey (a server with accounts), email, idToken, refreshToken, expires }. Used where that
// storage is (the service worker, the options page); the speech page asks the service worker (speech.js).
const SIGN_IN = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=';
const RENEW = 'https://securetoken.googleapis.com/v1/token?key=';
const WRONG = 'E-posta veya şifre hatalı.';
const ENDED = 'Oturumun süresi doldu; seçeneklerden yeniden giriş yapın.';
const MESSAGES = { INVALID_LOGIN_CREDENTIALS: WRONG, EMAIL_NOT_FOUND: WRONG, INVALID_PASSWORD: WRONG,
    INVALID_EMAIL: 'Geçerli bir e-posta adresi girin.', MISSING_PASSWORD: 'Şifrenizi girin.',
    USER_DISABLED: 'Bu hesap devre dışı bırakılmış.', TOO_MANY_ATTEMPTS_TRY_LATER: 'Çok fazla deneme yapıldı. Biraz bekleyip tekrar deneyin.',
    TOKEN_EXPIRED: ENDED, INVALID_REFRESH_TOKEN: ENDED, USER_NOT_FOUND: ENDED };

export const readServer = async () => (await chrome.storage.local.get('server')).server || null;
const saveServer = server => server ? chrome.storage.local.set({ server }) : chrome.storage.local.remove('server');

async function google(url, init) {
    const response = await fetch(url, { method: 'POST', ...init });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const code = String(data.error?.message || response.status).split(/[\s:]/u)[0];
    throw new Error(MESSAGES[code] || `Giriş yapılamadı: ${code}`);
}

/** The Reader server at `origin`: what it offers, kept when its TTS API is there. Returns whether it needs a sign-in. */
export async function connect(origin) {
    let runtime;
    try { runtime = await (await fetch(origin + '/api/runtime-config')).json(); }
    catch { throw new Error('Bu adreste bir Reader sunucusuna ulaşılamadı.'); }
    if (runtime.speech === false) throw new Error('Bu sunucuda TTS API kurulu değil.');
    let apiKey = null;
    if (runtime.authEnabled) {
        const config = await (await fetch(origin + '/api/firebase-config')).json().catch(() => ({}));
        if (!config.configured || !config.apiKey) throw new Error('Sunucunun Firebase giriş ayarları okunamadı.');
        apiKey = config.apiKey;
    }
    await saveServer({ url: origin, apiKey });
    return Boolean(apiKey);
}

export async function signIn(email, password) {
    const server = await readServer();
    const data = await google(SIGN_IN + server.apiKey, { headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }) });
    await saveServer({ ...server, email: data.email, idToken: data.idToken, refreshToken: data.refreshToken,
        expires: Date.now() + Number(data.expiresIn) * 1000 });
}

export async function signOut() {
    const { url, apiKey } = await readServer();
    await saveServer({ url, apiKey });
}

export const forget = () => saveServer(null);

// The sign-in's ID token (Firebase's last an hour), renewed shortly before it ends; one renewal at a time.
let renewing = null;
async function idToken(server) {
    if (!server.refreshToken) return null;
    if (server.expires - Date.now() > 60000) return server.idToken;
    renewing ||= google(RENEW + server.apiKey, { body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: server.refreshToken }) })
        .then(async data => {
            await saveServer({ ...server, idToken: data.id_token, refreshToken: data.refresh_token, expires: Date.now() + Number(data.expires_in) * 1000 });
            return data.id_token;
        })
        .finally(() => { renewing = null; });
    return renewing;
}

/** The connected server's address and its sign-in's token (null: a server without accounts); null without a server. */
export async function serverToken() {
    const server = await readServer();
    if (!server) return null;
    if (server.apiKey && !server.refreshToken) throw new Error('Eklentinin seçeneklerinden Reader hesabınızla giriş yapın.');
    return { url: server.url, token: await idToken(server) };
}
