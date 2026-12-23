import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const BACKEND_ORIGIN = process.env.READER_BACKEND_ORIGIN || 'http://127.0.0.1:3000';

// Injects runtime-served shared reader-core stylesheets and third-party globals
// after Vite's HTML pass so Vite never strips externalized <link> tags.
function runtimeAssetsPlugin() {
    return {
        name: 'ink-reader-runtime-assets',
        transformIndexHtml: {
            order: 'post',
            handler(html) {
                const tags = [
                    { tag: 'link', attrs: { rel: 'stylesheet', href: '/reader-core/style.css' }, injectTo: 'head-prepend' },
                    { tag: 'link', attrs: { rel: 'stylesheet', href: '/reader-core/pdf-layout.css' }, injectTo: 'head-prepend' },
                    { tag: 'link', attrs: { rel: 'stylesheet', href: '/reader-core/reader-link-history.css' }, injectTo: 'head-prepend' },
                    { tag: 'link', attrs: { rel: 'stylesheet', href: '/reader-core/page-turn.css' }, injectTo: 'head-prepend' },
                    { tag: 'link', attrs: { rel: 'stylesheet', href: '/reader-core/reader-theme.css' }, injectTo: 'head-prepend' },
                    { tag: 'link', attrs: { rel: 'stylesheet', href: '/node_modules/katex/dist/katex.min.css' }, injectTo: 'head-prepend' },
                    { tag: 'script', attrs: { src: '/node_modules/katex/dist/katex.min.js' }, injectTo: 'head' },
                    { tag: 'script', attrs: { src: '/libs/jszip.min.js' }, injectTo: 'head' }
                ];
                return { html, tags };
            }
        }
    };
}

export default defineConfig({
    plugins: [react(), tailwindcss(), runtimeAssetsPlugin()],
    base: '/',
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        sourcemap: false,
        rollupOptions: {
            external: [/^\/reader-core\//, /^\/frontend\/src\/i18n\//, /^\/node_modules\//, /^\/libs\//, /^\/firebase-config\.js$/]
        }
    },
    server: {
        port: 5173,
        proxy: {
            '/api': BACKEND_ORIGIN,
            '/uploads': BACKEND_ORIGIN,
            '/reader-core': BACKEND_ORIGIN,
            '/frontend/src/i18n': BACKEND_ORIGIN,
            '/node_modules': BACKEND_ORIGIN,
            '/libs': BACKEND_ORIGIN,
            '/reader-extension.zip': BACKEND_ORIGIN,
            '/firebase-config.js': BACKEND_ORIGIN
        }
    }
});
