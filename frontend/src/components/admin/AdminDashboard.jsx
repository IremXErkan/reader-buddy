import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    BookOpen,
    ChevronDown,
    HardDrive,
    Lock,
    LogOut,
    RefreshCw,
    Search,
    Shield,
    Trash2,
    Unlock,
    UserCheck,
    Users,
    UserX,
    X
} from 'lucide-react';
import { authErrorMessage } from '/reader-core/reader-auth.js';
import { createApiClient } from '../../services/api.js';
import { loadAccounts, loadRuntime } from '../../services/auth.js';
import { createAdminService } from '../../services/admin.js';
import { localeTag, t } from '/frontend/src/i18n/index.js';

const OWNERLESS = '__ownerless__';

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const value = bytes / 1024 ** exponent;
    return value.toLocaleString(localeTag(), { maximumFractionDigits: exponent === 0 ? 0 : value < 10 ? 2 : 1 }) + ' ' + units[exponent];
}

function formatTime(time) {
    return time ? new Date(time).toLocaleString(localeTag(), { dateStyle: 'medium', timeStyle: 'short' }) : '—';
}

function usageText(usage) {
    return t('admin.usage', {
        files: formatBytes(usage.file + usage.cover), pdf: formatBytes(usage.pdfCache), layout: formatBytes(usage.layoutCache)
    });
}

function accountLabel(account) {
    return account.ownerless ? t('admin.ownerless') : account.email || t('admin.emailUnknown');
}

export function AdminDashboard() {
    const [view, setView] = useState('loading'); // loading | signin | denied | dashboard
    const [notice, setNotice] = useState({ text: '', kind: 'info' });
    const [userLabel, setUserLabel] = useState('');
    const [signedIn, setSignedIn] = useState(false);
    const [deniedSetting, setDeniedSetting] = useState('');
    const [summary, setSummary] = useState(null);
    const [busyKey, setBusyKey] = useState('');

    // Sign-in form state
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [authError, setAuthError] = useState('');
    const [authPending, setAuthPending] = useState(false);

    // Firebase users state
    const [firebaseUsers, setFirebaseUsers] = useState([]);
    const [firebaseNext, setFirebaseNext] = useState(null);
    const [firebaseQuery, setFirebaseQuery] = useState('');
    const [activeSearch, setActiveSearch] = useState('');

    // Account books detail panel
    const [detailUid, setDetailUid] = useState(null);
    const [detailAccount, setDetailAccount] = useState(null);
    const [detailBooks, setDetailBooks] = useState([]);

    const accountsRef = useRef(null);
    const currentUserRef = useRef(null);
    const detailRef = useRef(null);

    const adminService = useMemo(() => {
        const api = createApiClient({
            async getToken() {
                try {
                    return (await currentUserRef.current?.getIdToken()) ?? null;
                } catch {
                    return null;
                }
            }
        });
        return createAdminService({ api });
    }, []);

    const showNotice = useCallback((text, kind = 'info') => {
        setNotice({ text: text || '', kind });
    }, []);

    const loadFirebaseUsers = useCallback(async (search = '', pageToken = '', append = false) => {
        const page = await adminService.listFirebaseUsers({ search, pageToken });
        setFirebaseUsers(prev => (append ? prev.concat(page.users || []) : page.users || []));
        setFirebaseNext(page.nextPageToken || null);
    }, [adminService]);

    const openDetail = useCallback(async (uid, currentSummary) => {
        setDetailUid(uid);
        const list = currentSummary?.accounts || [];
        const account = list.find(item => item.uid === uid) || { uid, ownerless: uid === OWNERLESS };
        try {
            const { books } = await adminService.getAccountBooks(uid);
            setDetailAccount(account);
            setDetailBooks(books || []);
            requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
        } catch (error) {
            showNotice(error.message, 'error');
        }
    }, [adminService, showNotice]);

    const refresh = useCallback(async (keepDetailUid = null) => {
        let me;
        try {
            me = await adminService.getMe();
        } catch (error) {
            showNotice(error.message, 'error');
            return;
        }
        setUserLabel(me.email || me.uid || '');
        if (!me.admin) {
            setDeniedSetting('ADMIN_UIDS=' + me.uid + (me.email ? `\n# ${t('admin.or')}\nADMIN_EMAILS=` + me.email : ''));
            setView('denied');
            return;
        }
        try {
            const data = await adminService.getSummary();
            setSummary(data);
            setView('dashboard');
            if (data.firebase) {
                loadFirebaseUsers(activeSearch, '', false).catch(err => showNotice(err.message, 'error'));
            }
            const targetUid = keepDetailUid;
            if (targetUid) {
                const stillExists = data.accounts.some(a => a.uid === targetUid)
                    || (targetUid === OWNERLESS && data.ownerless.books > 0);
                if (stillExists) await openDetail(targetUid, data);
                else setDetailUid(null);
            }
        } catch (error) {
            showNotice(error.message, 'error');
        }
    }, [activeSearch, adminService, loadFirebaseUsers, openDetail, showNotice]);

    useEffect(() => {
        let unsubscribe = null;
        let cancelled = false;

        async function init() {
            const runtime = await loadRuntime().catch(() => ({ authEnabled: true }));
            if (cancelled) return;
            const acc = runtime.authEnabled === false ? null : await loadAccounts();
            if (cancelled) return;
            accountsRef.current = acc;

            if (!acc) {
                if (runtime.authEnabled === false) {
                    await refresh();
                } else {
                    showNotice(t('admin.noFirebase'), 'error');
                    setView('signin');
                }
                return;
            }

            unsubscribe = acc.sdk.onAuthStateChanged(acc.auth, user => {
                currentUserRef.current = user;
                setSignedIn(Boolean(user));
                if (user) {
                    void refresh();
                } else {
                    setUserLabel('');
                    setSummary(null);
                    setDetailUid(null);
                    setView('signin');
                }
            });
        }

        void init();
        return () => {
            cancelled = true;
            if (typeof unsubscribe === 'function') unsubscribe();
        };
    }, [refresh, showNotice]);

    async function handleSignIn(event) {
        event.preventDefault();
        const acc = accountsRef.current;
        if (!acc) return;
        setAuthError('');
        setAuthPending(true);
        try {
            await acc.sdk.signInWithEmailAndPassword(acc.auth, email.trim(), password);
            setPassword('');
        } catch (error) {
            setAuthError(authErrorMessage(error, 'signin'));
        } finally {
            setAuthPending(false);
        }
    }

    async function handleSignOut() {
        const acc = accountsRef.current;
        if (acc) await acc.sdk.signOut(acc.auth);
    }

    async function handleToggleAccess(account) {
        const blocked = !account.blocked;
        if (blocked && !window.confirm(t('admin.blockConfirm', { name: accountLabel(account) }))) return;
        setBusyKey('access:' + account.uid);
        try {
            await adminService.setAccountAccess(account.uid, blocked);
            showNotice(t(blocked ? 'admin.accessClosed' : 'admin.accessOpened', { name: accountLabel(account) }));
            await refresh(detailUid);
        } catch (error) {
            showNotice(error.message, 'error');
        } finally {
            setBusyKey('');
        }
    }

    async function handleDeleteAccount(account) {
        const label = account.email || account.uid;
        const typed = window.prompt([
            t('admin.deletePrompt', { name: label, count: account.books, size: formatBytes(account.usage.total) }),
            summary?.firebase ? t('admin.deleteNoteFirebaseOn') : '',
            t(account.email ? 'admin.typeEmail' : 'admin.typeId')
        ].filter(Boolean).join('\n\n'));
        if (typed === null) return;
        if (typed.trim().toLowerCase() !== label.toLowerCase()) {
            showNotice(t('admin.typedWrong'), 'error');
            return;
        }
        setBusyKey('delete:' + account.uid);
        try {
            const result = await adminService.deleteAccount(account.uid);
            const nextDetail = detailUid === account.uid ? null : detailUid;
            if (!nextDetail) setDetailUid(null);
            const firebaseResult = !result.firebase
                ? ''
                : result.firebase.deleted
                    ? ' ' + t('admin.firebaseDeleted')
                    : ' ' + t('admin.firebaseDeleteFailed', { error: result.firebase.error });
            showNotice(
                t('admin.accountDeleted', { name: label, count: result.deletedBooks, size: formatBytes(result.freedBytes) }) + firebaseResult,
                result.firebase?.deleted === false ? 'error' : 'info'
            );
            await refresh(nextDetail);
        } catch (error) {
            showNotice(error.message, 'error');
        } finally {
            setBusyKey('');
        }
    }

    async function handleDeleteBook(book) {
        if (!window.confirm(t('admin.bookDeleteConfirm', { title: book.title, size: formatBytes(book.usage.total) }))) return;
        setBusyKey('book:' + book.id);
        try {
            const result = await adminService.deleteBook(book.id);
            showNotice(t('admin.bookDeleted', { title: book.title, size: formatBytes(result.freedBytes) }));
            await refresh(detailUid);
        } catch (error) {
            showNotice(error.message, 'error');
        } finally {
            setBusyKey('');
        }
    }

    async function handleFirebaseSearch(event) {
        event.preventDefault();
        const trimmed = firebaseQuery.trim();
        setActiveSearch(trimmed);
        try {
            await loadFirebaseUsers(trimmed, '', false);
        } catch (error) {
            showNotice(error.message, 'error');
        }
    }

    async function handleToggleFirebaseUser(user) {
        const label = user.email || user.uid;
        const disabled = !user.disabled;
        if (disabled && !window.confirm(t('admin.disableConfirm', { name: label }))) return;
        setBusyKey('fb-toggle:' + user.uid);
        try {
            const updated = await adminService.setFirebaseUserDisabled(user.uid, disabled);
            setFirebaseUsers(prev => prev.map(item => (item.uid === updated.uid ? updated : item)));
            showNotice(t(disabled ? 'admin.firebaseDisabled' : 'admin.firebaseEnabled', { name: label }));
        } catch (error) {
            showNotice(error.message, 'error');
        } finally {
            setBusyKey('');
        }
    }

    async function handleRevokeFirebaseUser(user) {
        const label = user.email || user.uid;
        if (!window.confirm(t('admin.revokeConfirm', { name: label }))) return;
        setBusyKey('fb-revoke:' + user.uid);
        try {
            await adminService.revokeFirebaseUser(user.uid);
            showNotice(t('admin.revoked', { name: label }));
        } catch (error) {
            showNotice(error.message, 'error');
        } finally {
            setBusyKey('');
        }
    }

    const accountRows = useMemo(() => {
        if (!summary) return [];
        const rows = [...summary.accounts];
        if (summary.ownerless?.books) {
            rows.push({
                uid: OWNERLESS,
                email: null,
                books: summary.ownerless.books,
                usage: summary.ownerless.usage,
                ownerless: true
            });
        }
        return rows;
    }, [summary]);

    const largestUsage = useMemo(() => {
        if (!summary) return 1;
        return Math.max(1, ...summary.accounts.map(a => a.usage.total), summary.ownerless?.usage?.total || 0);
    }, [summary]);

    const accountByUid = useMemo(() => {
        return new Map((summary?.accounts || []).map(a => [a.uid, a]));
    }, [summary]);

    const activePeople = useMemo(
        () => (summary?.accounts || []).filter(account => !account.deletedAt),
        [summary]
    );
    const closedCount = useMemo(
        () => activePeople.filter(account => account.blocked).length,
        [activePeople]
    );

    return (
        <div className="min-h-screen bg-[#121817] text-[#eeeae0] font-sans">
            <header className="sticky top-0 z-20 border-b border-[#2b3733] bg-[#1a2320]/95 backdrop-blur">
                <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-4">
                    <div className="flex items-center gap-3">
                        <img src="/reader-core/logo.svg" alt="" width={28} height={28} aria-hidden="true" className="h-7 w-7" />
                        <h1 className="font-display text-lg font-semibold tracking-tight text-[#eeeae0]">
                            {t('admin.title')}
                        </h1>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                        <span id="admin-user" className="text-sm text-[#aab6b0] mr-1">
                            {userLabel}
                        </span>
                        <button
                            type="button"
                            id="admin-refresh"
                            hidden={view !== 'dashboard'}
                            onClick={() => { showNotice(''); void refresh(detailUid); }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2b3733] bg-[#22302b] px-3 py-1.5 text-sm font-medium text-[#eeeae0] transition hover:bg-[#2d3936]"
                        >
                            <RefreshCw className="h-4 w-4" aria-hidden="true" /> {t('common.refresh')}
                        </button>
                        <a
                            href="/"
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2b3733] bg-[#22302b] px-3 py-1.5 text-sm font-medium text-[#eeeae0] no-underline transition hover:bg-[#2d3936]"
                        >
                            <BookOpen className="h-4 w-4" aria-hidden="true" /> {t('common.backToReader')}
                        </a>
                        <button
                            type="button"
                            id="admin-signout"
                            hidden={!signedIn}
                            onClick={() => void handleSignOut()}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-sm font-medium text-red-300 transition hover:bg-red-500/20"
                        >
                            <LogOut className="h-4 w-4" aria-hidden="true" /> {t('common.signOut')}
                        </button>
                    </div>
                </div>
            </header>

            <main className="mx-auto max-w-7xl space-y-6 px-5 py-7">
                <p
                    id="admin-message"
                    role="status"
                    data-kind={notice.kind}
                    hidden={!notice.text}
                    className={`rounded-xl border px-4 py-3 text-sm ${
                        notice.kind === 'error'
                            ? 'border-red-500/40 bg-red-950/50 text-red-200'
                            : 'border-blue-500/35 bg-blue-950/40 text-blue-100'
                    }`}
                >
                    {notice.text}
                </p>

                {/* Sign-In Section */}
                <section
                    id="admin-signin"
                    hidden={view !== 'signin'}
                    className="mx-auto max-w-md rounded-2xl border border-[#2b3733] bg-[#1a2320] p-6 shadow-xl"
                >
                    <div className="mb-4 flex items-center gap-2.5">
                        <Shield className="h-5 w-5 text-[#8ac1b3]" aria-hidden="true" />
                        <h2 className="font-display text-xl font-semibold">{t('admin.signInTitle')}</h2>
                    </div>
                    <p id="admin-signin-subtitle" className="mb-5 text-sm text-[#aab6b0]">
                        {t('admin.signInSubtitle')}
                    </p>
                    <form id="admin-auth-form" onSubmit={handleSignIn} className="space-y-3.5">
                        <input
                            type="email"
                            id="admin-auth-email"
                            value={email}
                            onChange={e => setEmail(e.target.value)}
                            placeholder={t('auth.emailPlaceholder')}
                            required
                            autoComplete="email"
                            className="w-full rounded-lg border border-[#364640] bg-[#121817] px-3.5 py-2.5 text-sm text-[#eeeae0] placeholder-[#6e7d79] focus:border-[#285a50] focus:outline-none"
                        />
                        <input
                            type="password"
                            id="admin-auth-password"
                            value={password}
                            onChange={e => setPassword(e.target.value)}
                            placeholder={t('auth.passwordPlaceholder')}
                            required
                            autoComplete="current-password"
                            className="w-full rounded-lg border border-[#364640] bg-[#121817] px-3.5 py-2.5 text-sm text-[#eeeae0] placeholder-[#6e7d79] focus:border-[#285a50] focus:outline-none"
                        />
                        <button
                            type="submit"
                            id="admin-auth-submit"
                            disabled={authPending}
                            className="w-full rounded-lg bg-[#214c43] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#285a50] disabled:opacity-50"
                        >
                            {authPending ? t('signIn.working') : t('common.signIn')}
                        </button>
                    </form>
                    <div
                        id="admin-auth-error"
                        role="alert"
                        style={{ display: authError ? 'block' : 'none' }}
                        className="mt-4 rounded-lg border border-red-500/40 bg-red-950/40 px-3.5 py-2.5 text-sm text-red-200"
                    >
                        {authError}
                    </div>
                </section>

                {/* Access Denied Section */}
                <section
                    id="admin-denied"
                    hidden={view !== 'denied'}
                    className="mx-auto max-w-2xl space-y-4 rounded-2xl border border-[#2b3733] bg-[#1a2320] p-6"
                >
                    <h2 className="flex items-center gap-2 font-display text-xl font-semibold text-amber-300">
                        <Lock className="h-5 w-5" aria-hidden="true" /> {t('admin.deniedTitle')}
                    </h2>
                    <p className="text-sm leading-relaxed text-[#aab6b0]">{t('admin.deniedIntro')}</p>
                    <pre
                        id="admin-denied-setting"
                        className="overflow-x-auto rounded-xl border border-[#2b3733] bg-[#121817] p-4 font-mono text-xs text-blue-200"
                    >
                        {deniedSetting}
                    </pre>
                    <p className="text-xs text-[#aab6b0]">{t('admin.deniedNote')}</p>
                </section>

                {/* Main Admin Dashboard */}
                <section id="admin-dashboard" hidden={view !== 'dashboard'} className="space-y-6">
                    {summary && (
                        <>
                            {/* KPI Summary Cards */}
                            <div id="admin-cards" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                                <article className="rounded-xl border border-[#2b3733] bg-[#1a2320] p-5">
                                    <div className="mb-1 flex items-center justify-between text-xs font-medium text-[#aab6b0]">
                                        <h3>{t('admin.spaceHeading')}</h3>
                                        <HardDrive className="h-4 w-4 text-[#8ac1b3]" aria-hidden="true" />
                                    </div>
                                    <strong className="block font-display text-2xl font-semibold text-[#eeeae0]">
                                        {formatBytes(summary.usage.total)}
                                    </strong>
                                    <p className="mt-2 text-xs leading-relaxed text-[#aab6b0]">
                                        {usageText(summary.usage)}
                                    </p>
                                </article>

                                <article className="rounded-xl border border-[#2b3733] bg-[#1a2320] p-5">
                                    <div className="mb-1 flex items-center justify-between text-xs font-medium text-[#aab6b0]">
                                        <h3>Disk</h3>
                                        <HardDrive className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                                    </div>
                                    <strong className="block font-display text-2xl font-semibold text-[#eeeae0]">
                                        {summary.disk ? t('admin.diskFree', { size: formatBytes(summary.disk.free) }) : '—'}
                                    </strong>
                                    {summary.disk?.total > 0 && (
                                        <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#2b3733]">
                                            <span
                                                className="block h-full rounded-full bg-[#285a50]"
                                                style={{
                                                    width: `${Math.max(0, Math.min(100, ((summary.disk.total - summary.disk.free) / summary.disk.total) * 100))}%`
                                                }}
                                            />
                                        </div>
                                    )}
                                    <p className="mt-2 text-xs text-[#aab6b0]">
                                        {summary.disk
                                            ? t('admin.diskTotal', {
                                                total: formatBytes(summary.disk.total), used: formatBytes(summary.disk.total - summary.disk.free)
                                            })
                                            : t('admin.diskUnknown')}
                                    </p>
                                </article>

                                <article className="rounded-xl border border-[#2b3733] bg-[#1a2320] p-5">
                                    <div className="mb-1 flex items-center justify-between text-xs font-medium text-[#aab6b0]">
                                        <h3>{t('admin.accountsHeading')}</h3>
                                        <Users className="h-4 w-4 text-amber-400" aria-hidden="true" />
                                    </div>
                                    <strong className="block font-display text-2xl font-semibold text-[#eeeae0]">
                                        {activePeople.length}
                                    </strong>
                                    <p className="mt-2 text-xs text-[#aab6b0]">
                                        {closedCount ? t('admin.closedCount', { count: closedCount }) : t('admin.allOpen')}
                                    </p>
                                </article>

                                <article className="rounded-xl border border-[#2b3733] bg-[#1a2320] p-5">
                                    <div className="mb-1 flex items-center justify-between text-xs font-medium text-[#aab6b0]">
                                        <h3>{t('admin.booksHeading')}</h3>
                                        <BookOpen className="h-4 w-4 text-sky-400" aria-hidden="true" />
                                    </div>
                                    <strong className="block font-display text-2xl font-semibold text-[#eeeae0]">
                                        {summary.books}
                                    </strong>
                                    <p className="mt-2 text-xs text-[#aab6b0]">
                                        {summary.ownerless?.books
                                            ? t('admin.ownerlessCount', { count: summary.ownerless.books })
                                            : t('admin.allOwned')}
                                    </p>
                                </article>

                                {summary.queue && (
                                    <article className="rounded-xl border border-[#2b3733] bg-[#1a2320] p-5 sm:col-span-2 lg:col-span-4">
                                        <h3 className="text-xs font-medium text-[#aab6b0]">{t('admin.queueHeading')}</h3>
                                        <strong className="mt-1 block font-display text-xl font-semibold text-[#eeeae0]">
                                            {t('admin.queuePages', { count: summary.queue.vps.pending + summary.queue.compute.pending })}
                                        </strong>
                                        <p className="mt-1.5 text-xs text-[#aab6b0]">
                                            {t('admin.queueServer', summary.queue.vps)}{' '}
                                            {t(summary.queue.workerEnabled ? 'admin.queueComputer' : 'admin.queueComputerOff', summary.queue.compute)}
                                        </p>
                                    </article>
                                )}
                            </div>

                            {/* Accounts Table */}
                            <section className="rounded-2xl border border-[#2b3733] bg-[#1a2320] p-5">
                                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                                    <h2 className="font-display text-lg font-semibold">{t('admin.accountsHeading')}</h2>
                                    <span id="admin-generated" className="text-xs text-[#aab6b0]">
                                        {t('admin.updated', { time: formatTime(summary.generatedAt) })}
                                    </span>
                                </div>
                                <div className="overflow-x-auto">
                                    <table className="w-full border-collapse text-left text-sm" id="admin-accounts">
                                        <thead>
                                            <tr className="border-b border-[#2b3733] text-xs text-[#aab6b0]">
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colAccount')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colBooks')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colUsage')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colLastSeen')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colStatus')}</th>
                                                <th className="py-2.5 font-medium"><span className="sr-only">{t('admin.actions')}</span></th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-[#2b3733]/70">
                                            {accountRows.length === 0 ? (
                                                <tr>
                                                    <td colSpan={6} className="py-6 text-center text-xs text-[#aab6b0]">
                                                        {t('admin.noAccounts')}
                                                    </td>
                                                </tr>
                                            ) : accountRows.map(account => {
                                                const you = account.uid === summary.you;
                                                const stateLabel = account.ownerless
                                                    ? '—'
                                                    : !account.blocked
                                                        ? t('admin.statusOpen')
                                                        : account.deletedAt
                                                            ? t('admin.statusDeletedClosed')
                                                            : t('admin.statusClosed');
                                                return (
                                                    <tr
                                                        key={account.uid}
                                                        data-uid={account.uid}
                                                        className={account.blocked ? 'opacity-65' : ''}
                                                    >
                                                        <td className="py-3 pr-4">
                                                            <div className="flex flex-col">
                                                                <strong className="flex flex-wrap items-center gap-1.5 font-medium text-[#eeeae0]">
                                                                    {accountLabel(account)}
                                                                    {account.admin && (
                                                                        <span className="rounded bg-blue-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-blue-300">
                                                                            {t('admin.badgeAdmin')}
                                                                        </span>
                                                                    )}
                                                                    {you && (
                                                                        <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                                                                            {t('admin.badgeYou')}
                                                                        </span>
                                                                    )}
                                                                </strong>
                                                                <small className="font-mono text-xs text-[#aab6b0]">
                                                                    {account.ownerless ? t('admin.ownerlessNote') : account.uid}
                                                                </small>
                                                            </div>
                                                        </td>
                                                        <td className="py-3 pr-4 tabular-nums">{account.books}</td>
                                                        <td className="py-3 pr-4" title={usageText(account.usage)}>
                                                            <div className="min-w-[130px] space-y-1">
                                                                <span className="text-xs font-medium tabular-nums">
                                                                    {formatBytes(account.usage.total)}
                                                                </span>
                                                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#2b3733]">
                                                                    <span
                                                                        className="block h-full rounded-full bg-[#285a50]"
                                                                        style={{ width: `${(100 * account.usage.total) / largestUsage}%` }}
                                                                    />
                                                                </div>
                                                            </div>
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs text-[#aab6b0]">
                                                            {formatTime(account.lastSeenAt)}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs">{stateLabel}</td>
                                                        <td className="py-3">
                                                            <div className="flex flex-wrap justify-end gap-1.5">
                                                                <button
                                                                    type="button"
                                                                    disabled={!account.books}
                                                                    onClick={() => void openDetail(account.uid, summary)}
                                                                    className="inline-flex items-center gap-1 rounded-md border border-[#2b3733] bg-[#22302b] px-2.5 py-1 text-xs font-medium text-[#eeeae0] hover:bg-[#2d3936] disabled:opacity-40"
                                                                >
                                                                    <BookOpen className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.actionBooks')}
                                                                </button>
                                                                {!account.ownerless && (
                                                                    <>
                                                                        <button
                                                                            type="button"
                                                                            disabled={(you && !account.blocked) || busyKey === 'access:' + account.uid}
                                                                            title={you ? t('admin.ownClose') : undefined}
                                                                            onClick={() => void handleToggleAccess(account)}
                                                                            className="inline-flex items-center gap-1 rounded-md border border-[#2b3733] bg-[#22302b] px-2.5 py-1 text-xs font-medium text-[#eeeae0] hover:bg-[#2d3936] disabled:opacity-40"
                                                                        >
                                                                            {account.blocked
                                                                                ? <><Unlock className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.actionOpenAccess')}</>
                                                                                : <><Lock className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.actionCloseAccess')}</>}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            disabled={you || busyKey === 'delete:' + account.uid}
                                                                            title={you ? t('admin.ownDelete') : t('admin.deleteData')}
                                                                            onClick={() => void handleDeleteAccount(account)}
                                                                            className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-40"
                                                                        >
                                                                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> {t('common.delete')}
                                                                        </button>
                                                                    </>
                                                                )}
                                                            </div>
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>

                                <p className="mt-4 text-xs leading-relaxed text-[#aab6b0]">
                                    {t('admin.deleteNoteBase')}{' '}
                                    <span id="admin-firebase-delete">
                                        {summary.firebase ? t('admin.deleteNoteFirebaseOn') : t('admin.deleteNoteFirebaseOff')}
                                    </span>
                                </p>
                                <p id="admin-firebase-off" hidden={Boolean(summary.firebase)} className="mt-2 text-xs text-[#aab6b0]">
                                    {t('admin.firebaseOff')}
                                </p>
                            </section>

                            {/* Firebase Users Table */}
                            <section
                                id="admin-firebase"
                                hidden={!summary.firebase}
                                className="rounded-2xl border border-[#2b3733] bg-[#1a2320] p-5"
                            >
                                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                                    <h2 className="font-display text-lg font-semibold">{t('admin.firebaseHeading')}</h2>
                                    <form id="admin-firebase-search" onSubmit={handleFirebaseSearch} role="search" className="flex items-center gap-2">
                                        <input
                                            type="search"
                                            id="admin-firebase-query"
                                            value={firebaseQuery}
                                            onChange={e => setFirebaseQuery(e.target.value)}
                                            placeholder={t('admin.firebaseSearchPlaceholder')}
                                            aria-label={t('admin.firebaseSearchAria')}
                                            maxLength={320}
                                            className="w-60 rounded-lg border border-[#364640] bg-[#121817] px-3 py-1.5 text-sm text-[#eeeae0] placeholder-[#6e7d79] focus:border-[#285a50] focus:outline-none"
                                        />
                                        <button
                                            type="submit"
                                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2b3733] bg-[#22302b] px-3 py-1.5 text-sm font-medium text-[#eeeae0] hover:bg-[#2d3936]"
                                        >
                                            <Search className="h-3.5 w-3.5" aria-hidden="true" /> {t('common.search')}
                                        </button>
                                    </form>
                                </div>

                                <div className="overflow-x-auto">
                                    <table className="w-full border-collapse text-left text-sm" id="admin-firebase-users">
                                        <thead>
                                            <tr className="border-b border-[#2b3733] text-xs text-[#aab6b0]">
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colAccount')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colCreated')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colLastSignIn')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colProvider')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colStatus')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colOnServer')}</th>
                                                <th className="py-2.5 font-medium"><span className="sr-only">{t('admin.actions')}</span></th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-[#2b3733]/70">
                                            {firebaseUsers.length === 0 ? (
                                                <tr>
                                                    <td colSpan={7} className="py-6 text-center text-xs text-[#aab6b0]">
                                                        {t('admin.noAccounts')}
                                                    </td>
                                                </tr>
                                            ) : firebaseUsers.map(user => {
                                                const account = accountByUid.get(user.uid);
                                                const you = user.uid === summary.you;
                                                const here = !account
                                                    ? '—'
                                                    : account.deletedAt
                                                        ? t('admin.statusDeletedClosed')
                                                        : t(account.blocked ? 'admin.onServerClosed' : 'admin.onServer', { count: account.books, size: formatBytes(account.usage.total) });
                                                return (
                                                    <tr key={user.uid} className={user.disabled ? 'opacity-65' : ''}>
                                                        <td className="py-3 pr-4">
                                                            <div className="flex flex-col">
                                                                <strong className="flex flex-wrap items-center gap-1.5 font-medium text-[#eeeae0]">
                                                                    {user.email || t('admin.noEmail')}
                                                                    {account?.admin && (
                                                                        <span className="rounded bg-blue-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-blue-300">
                                                                            {t('admin.badgeAdmin')}
                                                                        </span>
                                                                    )}
                                                                    {you && (
                                                                        <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                                                                            {t('admin.badgeYou')}
                                                                        </span>
                                                                    )}
                                                                </strong>
                                                                <small className="font-mono text-xs text-[#aab6b0]">{user.uid}</small>
                                                            </div>
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs text-[#aab6b0]">{formatTime(user.createdAt)}</td>
                                                        <td className="py-3 pr-4 text-xs text-[#aab6b0]">{formatTime(user.lastSignInAt)}</td>
                                                        <td className="py-3 pr-4 text-xs">
                                                            {(user.providers || []).map(id => (id === 'password' ? t('admin.password') : id)).join(', ') || '—'}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs">
                                                            {user.disabled ? t('admin.statusDisabled') : t('admin.statusActive')}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs text-[#aab6b0]">{here}</td>
                                                        <td className="py-3">
                                                            <div className="flex flex-wrap justify-end gap-1.5">
                                                                <button
                                                                    type="button"
                                                                    disabled={(you && !user.disabled) || busyKey === 'fb-toggle:' + user.uid}
                                                                    title={you ? t('admin.ownDisable') : undefined}
                                                                    onClick={() => void handleToggleFirebaseUser(user)}
                                                                    className="inline-flex items-center gap-1 rounded-md border border-[#2b3733] bg-[#22302b] px-2.5 py-1 text-xs font-medium text-[#eeeae0] hover:bg-[#2d3936] disabled:opacity-40"
                                                                >
                                                                    {user.disabled
                                                                        ? <><UserCheck className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.actionEnable')}</>
                                                                        : <><UserX className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.actionDisable')}</>}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={busyKey === 'fb-revoke:' + user.uid}
                                                                    onClick={() => void handleRevokeFirebaseUser(user)}
                                                                    className="inline-flex items-center gap-1 rounded-md border border-[#2b3733] bg-[#22302b] px-2.5 py-1 text-xs font-medium text-[#eeeae0] hover:bg-[#2d3936] disabled:opacity-40"
                                                                >
                                                                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.actionRevoke')}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={you || busyKey === 'delete:' + user.uid}
                                                                    title={you ? t('admin.ownDelete') : t('admin.deleteFirebase')}
                                                                    onClick={() => void handleDeleteAccount(account || { uid: user.uid, email: user.email, books: 0, usage: { total: 0 } })}
                                                                    className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-40"
                                                                >
                                                                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> {t('common.delete')}
                                                                </button>
                                                            </div>
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>

                                <div id="admin-firebase-more" className="mt-4">
                                    {firebaseNext && (
                                        <button
                                            type="button"
                                            onClick={() => void loadFirebaseUsers(activeSearch, firebaseNext, true)}
                                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#2b3733] bg-[#22302b] px-3 py-1.5 text-xs font-medium text-[#eeeae0] hover:bg-[#2d3936]"
                                        >
                                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> {t('admin.more')}
                                        </button>
                                    )}
                                </div>
                                <p className="mt-3 text-xs text-[#aab6b0]">{t('admin.firebaseSessionNote')}</p>
                            </section>

                            {/* Account Books Detail Panel */}
                            <section
                                ref={detailRef}
                                id="admin-detail"
                                hidden={!detailUid}
                                className="rounded-2xl border border-[#2b3733] bg-[#1a2320] p-5"
                            >
                                <div className="mb-4 flex items-center justify-between gap-2">
                                    <h2 id="admin-detail-title" className="font-display text-lg font-semibold">
                                        {detailAccount ? t('admin.detailTitle', { name: accountLabel(detailAccount) }) : t('admin.booksHeading')}
                                    </h2>
                                    <button
                                        type="button"
                                        id="admin-detail-close"
                                        onClick={() => setDetailUid(null)}
                                        className="inline-flex items-center gap-1 rounded-lg border border-[#2b3733] bg-[#22302b] px-3 py-1.5 text-xs font-medium text-[#eeeae0] hover:bg-[#2d3936]"
                                    >
                                        <X className="h-3.5 w-3.5" aria-hidden="true" /> {t('common.close')}
                                    </button>
                                </div>
                                <div id="admin-devices" className="mb-3 flex flex-wrap gap-2" />
                                <div className="overflow-x-auto">
                                    <table className="w-full border-collapse text-left text-sm" id="admin-books">
                                        <thead>
                                            <tr className="border-b border-[#2b3733] text-xs text-[#aab6b0]">
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colBook')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colType')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colFile')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colCache')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colTotal')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colProgress')}</th>
                                                <th className="py-2.5 pr-4 font-medium">{t('admin.colLastRead')}</th>
                                                <th className="py-2.5 font-medium"><span className="sr-only">{t('admin.actions')}</span></th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-[#2b3733]/70">
                                            {detailBooks.length === 0 ? (
                                                <tr>
                                                    <td colSpan={8} className="py-6 text-center text-xs text-[#aab6b0]">
                                                        {t('admin.noBooks')}
                                                    </td>
                                                </tr>
                                            ) : detailBooks.map(book => {
                                                const cache = book.usage.pdfCache + book.usage.layoutCache;
                                                const lastRead = book.positionUpdatedAt
                                                    ? formatTime(book.positionUpdatedAt)
                                                        + (book.positionDevice?.label ? ' · ' + book.positionDevice.label : '')
                                                    : '—';
                                                return (
                                                    <tr key={book.id}>
                                                        <td className="py-3 pr-4 font-medium text-[#eeeae0]" title={book.id}>
                                                            {book.title}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs text-[#aab6b0]">
                                                            {(book.type || '—').toUpperCase()}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs tabular-nums">
                                                            {formatBytes(book.usage.file + book.usage.cover)}
                                                        </td>
                                                        <td
                                                            className="py-3 pr-4 text-xs tabular-nums text-[#aab6b0]"
                                                            title={t('admin.cacheUsage', { pdf: formatBytes(book.usage.pdfCache), layout: formatBytes(book.usage.layoutCache) })}
                                                        >
                                                            {formatBytes(cache)}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs font-medium tabular-nums">
                                                            {formatBytes(book.usage.total)}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs tabular-nums">
                                                            {t('common.percent', { value: Math.round(book.progress) })}
                                                        </td>
                                                        <td className="py-3 pr-4 text-xs text-[#aab6b0]">
                                                            {lastRead}
                                                        </td>
                                                        <td className="py-3 text-right">
                                                            <button
                                                                type="button"
                                                                disabled={busyKey === 'book:' + book.id}
                                                                onClick={() => void handleDeleteBook(book)}
                                                                className="inline-flex items-center gap-1 rounded-md border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-40"
                                                            >
                                                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> {t('common.delete')}
                                                            </button>
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            </section>
                        </>
                    )}
                </section>
            </main>
        </div>
    );
}
