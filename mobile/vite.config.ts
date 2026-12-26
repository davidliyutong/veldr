import { sharedVendorAliases, uiResolve, uiRuntime } from '@workspace/ui/vite';
import { clientBoundaries } from '../scripts/client-boundaries.mts';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { katexWoff2, monacoWithoutMaps, preloadWasm } from '@workspace/terminal/vite';
import { fillIndexHtml, webManifest } from './src/app/manifest.ts';

// The mobile build loads only the active locale chunk dynamically
// (src/i18n/renderer.ts), while Vitest keeps the synchronous entry.
function dynamicLocale(): Plugin {
  const path = (name: string) => fileURLToPath(new URL('./src/i18n/' + name, import.meta.url)).replaceAll('\\', '/');
  const entry = path('index.ts');
  const renderer = path('renderer.ts');
  return {
    name: 'dynamic-locale',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (process.env.VITEST) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved?.id.replaceAll('\\', '/') === entry) return renderer;
      return null;
    },
  };
}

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

const cloudDevTarget = process.env.CLOUD_DEV_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  // As the web UI's build: KaTeX's fonts as woff2 only, and no source maps
  // for chunks made only of packages' code (the code grammars, KaTeX,
  // Mermaid), which would be most of the app's size.
  plugins: [
    clientBoundaries(resolve(import.meta.dirname, '..'), 'mobile'),
    uiRuntime(),
    dynamicLocale(),
    react(),
    mobilePwaManifest(),
    katexWoff2(),
    monacoWithoutMaps(),
    preloadWasm(),
  ],
  resolve: uiResolve(import.meta.dirname, [], sharedVendorAliases()),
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
