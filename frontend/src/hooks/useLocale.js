import { useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { getLocale, onLocaleChange } from '/frontend/src/i18n/index.js';

// Rendered at once: reader-core then updates its own texts in the same elements.
const subscribe = render => onLocaleChange(() => flushSync(render));

/** The interface language; the component and those below it render again when it changes. */
export function useLocale() {
    return useSyncExternalStore(subscribe, getLocale);
}
