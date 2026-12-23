// The extension's options: the Reader server whose TTS API it may use, and the sign-in to it (account.js).
import { connect, forget, readServer, signIn, signOut } from './account.js';

const $ = id => document.getElementById(id);

async function show(message = null) {
    const server = await readServer();
    if (server) $('address').value = server.url;
    $('sign-in').hidden = !server?.apiKey || Boolean(server.refreshToken);
    $('sign-out').hidden = !server?.refreshToken;
    $('forget').hidden = !server;
    $('status').textContent = message ?? (!server ? 'Sunucu bağlı değil: eklenti tarayıcının seslerini kullanır.'
        : server.refreshToken ? `Bağlı: ${server.url} · ${server.email}`
        : server.apiKey ? `${server.url} hesap istiyor: Reader hesabınızla giriş yapın.`
        : `Bağlı: ${server.url} (hesapsız sunucu)`);
}

$('server-form').addEventListener('submit', async event => {
    event.preventDefault();
    const typed = $('address').value.trim();
    let origin;
    try { origin = new URL(/^https?:\/\//iu.test(typed) ? typed : 'http://' + typed).origin; }
    catch { return show('Geçerli bir adres girin (ör. http://localhost:3000).'); }
    // Asked first, while the click still counts as the user's: the browser allows the request only then.
    if (!await chrome.permissions.request({ origins: [origin + '/*'] })) return show('Eklentiye bu sunucuya erişim izni verilmedi.');
    try {
        const accounts = await connect(origin);
        await show(accounts ? `${origin} hesap istiyor: Reader hesabınızla giriş yapın.` : null);
    } catch (error) { await show(error.message); }
});

$('sign-in').addEventListener('submit', async event => {
    event.preventDefault();
    try {
        await signIn($('email').value.trim(), $('password').value);
        $('password').value = '';
        await show();
    } catch (error) { await show(error.message); }
});

$('sign-out').addEventListener('click', async () => { await signOut(); await show(); });
$('forget').addEventListener('click', async () => {
    const server = await readServer();
    await forget();
    if (server) await chrome.permissions.remove({ origins: [server.url + '/*'] }).catch(() => {});
    await show();
});

show();
