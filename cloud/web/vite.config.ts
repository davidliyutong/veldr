import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { APP_NAME } from './src/brand.ts';

function brandHtmlPlugin(): Plugin {
  return {
    name: 'cloud-portal-brand-html',
    transformIndexHtml: (html) => html.replaceAll('%APP_NAME%', APP_NAME),
  };
}

const apiTarget = process.env.CLOUD_DEV_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [react(), brandHtmlPlugin()],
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
