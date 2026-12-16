import { uiResolve, uiRuntime } from '@workspace/ui/vite';
import { clientBoundaries } from '../../scripts/client-boundaries.mts';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tokens from '../../spec/tokens.json' with { type: 'json' };
import { APP_NAME } from './src/brand.ts';

/** index.html's title, and the browser's bar in the top bar's grey of each
 * theme (the design tokens' sidebar color) until the page sets its own. */
function brandHtmlPlugin(): Plugin {
  return {
    name: 'cloud-portal-brand-html',
    transformIndexHtml: (html) =>
      html
        .replaceAll('%APP_NAME%', APP_NAME)
        .replaceAll('%BAR_DARK%', tokens.color.sidebar.dark)
        .replaceAll('%BAR_LIGHT%', tokens.color.sidebar.light),
  };
}

const apiTarget = process.env.CLOUD_DEV_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [clientBoundaries(resolve(import.meta.dirname, '../..'), 'cloud/web'), uiRuntime(), react(), brandHtmlPlugin()],
  resolve: uiResolve(import.meta.dirname),
  server: {
    host: '127.0.0.1',
    port: 5174,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: false,
      },
      '/v1': {
        target: apiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
    fs: {
      allow: [resolve(import.meta.dirname, '../..')],
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
