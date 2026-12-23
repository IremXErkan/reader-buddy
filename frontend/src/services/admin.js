// RESTful Admin service for /api/admin/* endpoints.

import { t } from '/frontend/src/i18n/index.js';
import { JSON_HEADERS } from './api.js';

export function createAdminService({ api }) {
    return {
        getMe: () => api.requestJson('/api/admin/me', {}, t('requests.adminState')),
        getSummary: () => api.requestJson('/api/admin/summary', {}, t('requests.adminSummary')),
        getAccountBooks: uid =>
            api.requestJson('/api/admin/accounts/' + encodeURIComponent(uid) + '/books', {}, t('requests.books')),
        setAccountAccess: (uid, blocked) =>
            api.requestJson('/api/admin/accounts/' + encodeURIComponent(uid) + '/access', {
                method: 'POST',
                headers: JSON_HEADERS,
                body: JSON.stringify({ blocked })
            }, t('requests.adminAccess')),
        deleteAccount: uid =>
            api.requestJson('/api/admin/accounts/' + encodeURIComponent(uid), { method: 'DELETE' }, t('requests.adminAccountDelete')),
        deleteBook: bookId =>
            api.requestJson('/api/admin/books/' + encodeURIComponent(bookId), { method: 'DELETE' }, t('requests.bookDelete')),
        listFirebaseUsers: ({ search = '', pageToken = '' } = {}) => {
            const params = new URLSearchParams();
            if (search) params.set('search', search);
            else if (pageToken) params.set('pageToken', pageToken);
            return api.requestJson('/api/admin/firebase/users?' + params.toString(), {}, t('requests.firebaseUsers'));
        },
        setFirebaseUserDisabled: (uid, disabled) =>
            api.requestJson('/api/admin/firebase/users/' + encodeURIComponent(uid) + '/disabled', {
                method: 'POST',
                headers: JSON_HEADERS,
                body: JSON.stringify({ disabled })
            }, t('requests.firebaseUpdate')),
        revokeFirebaseUser: uid =>
            api.requestJson('/api/admin/firebase/users/' + encodeURIComponent(uid) + '/revoke', {
                method: 'POST'
            }, t('requests.firebaseRevoke'))
    };
}
