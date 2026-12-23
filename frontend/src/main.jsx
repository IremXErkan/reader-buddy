import { createRoot } from 'react-dom/client';
import './styles/app.css';
import './styles/library.css';
import './styles/notes.css';
import './styles/calls.css';
import App from './App.jsx';
import { readSettingsCookie } from '/reader-core/reader-device.js';
import { DEFAULT_LOCALE, setLocale } from '/frontend/src/i18n/index.js';

setLocale(readSettingsCookie().language || DEFAULT_LOCALE);

const rootEl = document.getElementById('root');
if (rootEl) {
    createRoot(rootEl).render(<App />);
}
