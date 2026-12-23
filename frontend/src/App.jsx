import { useLocale } from './hooks/useLocale.js';
import { useRoute } from './hooks/useRoute.js';
import { ReaderShellPage } from './pages/ReaderShellPage.jsx';
import { AdminPage } from './pages/AdminPage.jsx';

export default function App() {
    useLocale();
    const { isAdmin } = useRoute();
    return isAdmin ? <AdminPage /> : <ReaderShellPage />;
}
