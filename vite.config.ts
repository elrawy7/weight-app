/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { readFileSync } from 'node:fs';
import pkg from './package.json';

// P-0 preview flavour (PREVIEW-SETUP v2 §3). Only '1' or unset are accepted; anything else stops the build (check N-3).
const PREVIEW_ENV = process.env.PREVIEW;
if (PREVIEW_ENV !== undefined && PREVIEW_ENV !== '1') throw new Error(`PREVIEW must be '1' or unset, got '${PREVIEW_ENV}'`);
const PREVIEW = PREVIEW_ENV === '1';
const icon = (f: string) => (PREVIEW ? `icons/preview-${f}` : `icons/${f}`);
const previewAssets: Plugin = {
  name: 'weight-preview-flavour',
  transformIndexHtml: (html) => (PREVIEW
    ? html.replace('<title>Weight</title>', '<title>Weight Preview</title>')
      .replace('content="Weight"', 'content="Weight Preview"')
      .replace('<meta name="theme-color" content="#0E1116" />', '<meta name="theme-color" content="#F57C00" />')
      .replace('./icons/favicon.svg', './icons/preview-favicon.svg')
      .replace('./icons/apple-touch-icon.png', './icons/preview-apple-touch-icon.png')
    : html),
  generateBundle() {
    if (!PREVIEW) return;
    for (const f of ['preview-icon-192.png', 'preview-icon-512.png', 'preview-icon-maskable-512.png', 'preview-apple-touch-icon.png', 'preview-favicon.svg']) {
      this.emitFile({ type: 'asset', fileName: `icons/${f}`, source: readFileSync(`preview-assets/icons/${f}`) });
    }
  },
};

// Relative base so the same build works at https://<user>.github.io/<repo>/ and at a domain root.
export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(PREVIEW ? `${pkg.version}-preview` : pkg.version), __BUILD_TIME__: JSON.stringify(new Date().toISOString()), __PREVIEW__: JSON.stringify(PREVIEW) },
  plugins: [
    react(),
    previewAssets,
    VitePWA({
      registerType: 'prompt', // never reload silently (PWA-03)
      injectRegister: false,
      includeAssets: PREVIEW ? [] : ['icons/apple-touch-icon.png', 'icons/favicon.svg'],
      manifest: {
        id: PREVIEW ? './?preview' : './',
        name: PREVIEW ? 'Weight Preview' : 'Weight',
        short_name: PREVIEW ? 'Weight Preview' : 'Weight',
        description: 'Personal gym log – works offline, data stays on this device.',
        lang: 'en',
        dir: 'ltr',
        start_url: './',
        scope: './',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#0E1116',
        theme_color: PREVIEW ? '#F57C00' : '#0E1116',
        icons: [
          { src: icon('icon-192.png'), sizes: '192x192', type: 'image/png' },
          { src: icon('icon-512.png'), sizes: '512x512', type: 'image/png' },
          { src: icon('icon-maskable-512.png'), sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,webmanifest}'],
        ...(PREVIEW ? { cacheId: 'weight-preview', globIgnores: ['icons/icon-*.png', 'icons/apple-touch-icon.png', 'icons/favicon.svg'] } : {}),
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
        clientsClaim: false,
        skipWaiting: false,
      },
    }),
  ],
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 900 },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
  },
});
