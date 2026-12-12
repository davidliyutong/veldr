import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { katexWoff2, monacoWithoutMaps } from '../web/vitePlugins.ts';
import { fillIndexHtml, webManifest } from './src/app/manifest.ts';

/** The installed app's manifest, and index.html's name, description and
 * bar colors (src/app/manifest.ts). */
function mobilePwaManifest(): Plugin {
  const manifest = JSON.stringify(webManifest(), null, 2);

  return {
    name: 'mobile-pwa-manifest',
    transformIndexHtml: fillIndexHtml,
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

// The web UI's and kit's messages load only the active language, as the web
// UI's own build does (../web/vite.config.ts dynamicLocale); tests keep the
// synchronous entries.
function webLocale(): Plugin {
  const entry = fileURLToPath(new URL('../web/src/i18n/index.ts', import.meta.url));
  const renderer = fileURLToPath(new URL('../web/src/i18n/renderer.ts', import.meta.url));
  const kitEntry = fileURLToPath(new URL('../web/src/i18n/kit.ts', import.meta.url));
  const kitRenderer = fileURLToPath(new URL('../web/src/i18n/kit.renderer.ts', import.meta.url));
  return {
    name: 'web-locale',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved?.id === entry) return renderer;
      if (resolved?.id === kitEntry) return kitRenderer;
      return null;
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
