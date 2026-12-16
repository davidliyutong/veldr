import { uiResolve, uiRuntime } from '@workspace/ui/vite';
import { clientBoundaries } from '../scripts/client-boundaries.mts';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { katexWoff2, monacoWithoutMaps } from '@workspace/terminal/vite';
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

const cloudDevTarget = process.env.CLOUD_DEV_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  // As the web UI's build: KaTeX's fonts as woff2 only, and no source maps
  // for chunks made only of packages' code (the code grammars, KaTeX,
  // Mermaid), which would be most of the app's size.
  plugins: [
    clientBoundaries(resolve(import.meta.dirname, '..'), 'mobile'),
    uiRuntime(),
    react(),
    mobilePwaManifest(),
    katexWoff2(),
    monacoWithoutMaps(),
  ],
  resolve: uiResolve(import.meta.dirname),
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
