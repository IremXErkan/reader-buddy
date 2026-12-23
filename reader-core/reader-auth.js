// Signing in and creating an account are separate steps: a mistyped or new address
// never creates an account by itself. Firebase error codes become messages the reader
// can act on. Shared by the reader (three versions) and the Local/VPS admin page.

import { onLocaleChange, t } from '../frontend/src/i18n/index.js';

export function authErrorMessage(error, mode) {
    switch (error?.code) {
        case 'auth/invalid-credential':
        case 'auth/invalid-login-credentials':
        case 'auth/wrong-password':
        case 'auth/user-not-found':
            return t('signIn.badCredentials');
        case 'auth/email-already-in-use':
            return t('signIn.emailInUse');
        case 'auth/weak-password':
            return t('signIn.weakPassword');
        case 'auth/invalid-email':
        case 'auth/missing-email':
            return t('signIn.badEmail');
        case 'auth/missing-password':
            return t('signIn.noPassword');
        case 'auth/too-many-requests':
            return t('signIn.tooMany');
        case 'auth/network-request-failed':
            return t('signIn.offline');
        case 'auth/user-disabled':
            return t('signIn.disabled');
        case 'auth/operation-not-allowed':
            return t('signIn.notAllowed');
        default:
            return t(mode === 'signup' ? 'signIn.signUpFailed' : 'signIn.signInFailed', { error: error?.message || String(error) });
    }
}

// Dictionary keys.
const MODES = {
    signin: { submit: 'auth.submitLogin', question: 'auth.switchQuestion', toggle: 'auth.switchCreate', password: 'current-password' },
    signup: { submit: 'signIn.signUpSubmit', question: 'signIn.signUpQuestion', toggle: 'signIn.signUpToggle', password: 'new-password',
        subtitle: 'signIn.signUpSubtitle' }
};

/**
 * auth = { signIn(email, password), signUp(email, password) }.
 * signInSubtitle(): the subtitle of signing in.
 * Elements: form, email, password, confirm (repeat password), submit, error, subtitle,
 * question (the "no account?" text) and toggle (switches between the two modes).
 */
export function installAuthForm({ auth, form, email, password, confirm, submit, error, subtitle, question, toggle,
    signInSubtitle = () => t('auth.subtitle') }) {
    let mode = 'signin';
    let working = false;

    function showError(message) {
        error.textContent = message;
        error.style.display = message ? 'block' : 'none';
    }

    function showTexts() {
        const texts = MODES[mode];
        submit.textContent = t(working ? 'signIn.working' : texts.submit);
        if (question) question.textContent = t(texts.question);
        if (toggle) toggle.textContent = t(texts.toggle);
        if (subtitle) subtitle.textContent = texts.subtitle ? t(texts.subtitle) : signInSubtitle();
    }

    // Without a toggle (the admin page) the form only signs in.
    function setMode(next) {
        mode = toggle ? next : 'signin';
        const texts = MODES[mode];
        form.dataset.mode = mode;
        showTexts();
        password.autocomplete = texts.password;
        if (confirm) {
            confirm.hidden = mode !== 'signup';
            confirm.required = mode === 'signup';
            confirm.autocomplete = 'new-password';
        }
        showError('');
    }

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!auth) return;
        const address = email.value.trim();
        if (mode === 'signup' && password.value !== confirm.value) {
            showError(t('signIn.passwordsDiffer'));
            confirm.focus();
            return;
        }
        showError('');
        working = true;
        showTexts();
        submit.disabled = true;
        if (toggle) toggle.disabled = true;
        try {
            if (mode === 'signup') await auth.signUp(address, password.value);
            else await auth.signIn(address, password.value);
            password.value = '';
            if (confirm) confirm.value = '';
        } catch (failure) {
            showError(authErrorMessage(failure, mode));
        } finally {
            working = false;
            showTexts();
            submit.disabled = false;
            if (toggle) toggle.disabled = false;
        }
    });
    toggle?.addEventListener('click', () => {
        setMode(mode === 'signin' ? 'signup' : 'signin');
        (email.value ? password : email).focus();
    });
    setMode('signin');
    // A message on the screen belongs to the other language.
    onLocaleChange(() => { showTexts(); showError(''); });
    return { showError, setMode, get mode() { return mode; } };
}
