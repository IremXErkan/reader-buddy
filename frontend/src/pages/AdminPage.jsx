import { useEffect } from 'react';
import { AdminDashboard } from '../components/admin/AdminDashboard.jsx';
import { t } from '/frontend/src/i18n/index.js';

export function AdminPage() {
    useEffect(() => {
        document.title = t('admin.title');
        document.body.setAttribute('data-page', 'admin');
        return () => document.body.removeAttribute('data-page');
    }, []);

    return <AdminDashboard />;
}
