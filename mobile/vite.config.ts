import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tokens from '../spec/tokens.json' with { type: 'json' };
import { katexWoff2, monacoWithoutMaps } from '../web/vitePlugins.ts';
import { APP_NAME } from './src/brand.ts';
import { en } from './src/i18n/en.ts';

/** The installed app's splash and bar before the page shows: the design
 * tokens' dark background (the app sets `theme-color` to the theme in use). */
const BACKGROUND = tokens.color.background.dark;

function mobilePwaManifest(): Plugin {
  const manifest = JSON.stringify(
    {
      name: APP_NAME,
      short_name: APP_NAME,
      description: en['app.description'],
      lang: 'en',
      start_url: '/?source=pwa',
      scope: '/',
      display: 'standalone',
      background_color: BACKGROUND,
      theme_color: BACKGROUND,
      icons: [
        { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    },
    null,
    2,
  );

  return {
    name: 'mobile-pwa-manifest',
    transformIndexHtml: (html) =>
      html
        .replaceAll('%APP_NAME%', APP_NAME)
        .replaceAll('%THEME_COLOR%', BACKGROUND)
        .replaceAll('%APP_DESCRIPTION%', en['app.description']),
    configureServer(server) {
      server.middlewares.use('/manifest.webmanifest', (_req, res) => {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.end(manifest);
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: manifest });
    },
  };
}

// The web UI's modules the app draws with (its conversation view, ../web/src)
// share the app's React and stores: one copy of each, whichever directory
// imports it.
const SHARED_PACKAGES = ['react', 'react-dom', 'zustand', 'lucide-react'];

// The web UI's messages load only the active language, as its own build does
// (../web/vite.config.ts dynamicLocale, ../web/src/i18n/renderer.ts); tests
// keep the synchronous entry.
function webLocale(): Plugin {
  const entry = fileURLToPath(new URL('../web/src/i18n/index.ts', import.meta.url));
  const renderer = fileURLToPath(new URL('../web/src/i18n/renderer.ts', import.meta.url));
  return {
    name: 'web-locale',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved?.id === entry ? renderer : null;
    },
  };
}

const cloudDevTarget = process.env.CLOUD_DEV_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  // As the web UI's build: KaTeX's fonts as woff2 only, and no source maps
  // for chunks made only of packages' code (the code grammars, KaTeX,
  // Mermaid), which would be most of the app's size.
  plugins: [webLocale(), react(), mobilePwaManifest(), katexWoff2(), monacoWithoutMaps()],
  resolve: { dedupe: SHARED_PACKAGES },
  server: {
    host: '127.0.0.1',
    port: 5175,
    fs: {
      allow: [resolve(import.meta.dirname, '..')],
    },
    proxy: {
      '/api': {
        target: cloudDevTarget,
        changeOrigin: true,
      },
      '/v1': {
        target: cloudDevTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
  },
});
