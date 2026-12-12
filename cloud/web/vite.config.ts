import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// The web UI's kit (../../web/src/ui) draws the portal with the portal's
// React and icons: one copy of each, whichever directory imports it.
const SHARED_PACKAGES = ['react', 'react-dom', 'lucide-react'];

// The kit's messages load only the active language, as the web UI's own
// build does (../../web/vite.config.ts dynamicLocale, ../../web/src/i18n/
// renderer.ts); tests keep the synchronous entry.
function webLocale(): Plugin {
  const entry = fileURLToPath(new URL('../../web/src/i18n/index.ts', import.meta.url));
  const renderer = fileURLToPath(new URL('../../web/src/i18n/renderer.ts', import.meta.url));
  return {
    name: 'web-locale',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved?.id === entry ? renderer : null;
    },
  };
}

const apiTarget = process.env.CLOUD_DEV_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [webLocale(), react(), brandHtmlPlugin()],
  resolve: { dedupe: SHARED_PACKAGES },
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
