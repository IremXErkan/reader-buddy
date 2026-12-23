import { useEffect, useState } from 'react';

export function useRoute() {
    const [pathname, setPathname] = useState(() => window.location.pathname);

    useEffect(() => {
        const onPop = () => setPathname(window.location.pathname);
        window.addEventListener('popstate', onPop);
        return () => window.removeEventListener('popstate', onPop);
    }, []);

    return {
        pathname,
        isAdmin: pathname === '/admin' || pathname === '/admin/'
    };
}
