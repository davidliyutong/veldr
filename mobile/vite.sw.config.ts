import { resolve } from 'node:path';
import { clientBoundaries } from '../scripts/client-boundaries.mts';
import { defineConfig } from 'vite';

// Builds `src/sw.ts` into a self-contained single-file `dist/sw.js` with zero
// external chunk imports so both iOS Safari 16.4+ and Android Chrome Service
// Workers execute HPKE push decryption reliably offline and in background wakeups.
export default defineConfig({
  plugins: [clientBoundaries(resolve(import.meta.dirname, '..'), 'mobile-worker')],
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: true,
    target: 'es2022',
    lib: {
      entry: resolve(import.meta.dirname, 'src/sw.ts'),
      name: 'MobileServiceWorker',
      formats: ['iife'],
      fileName: () => 'sw.js',
    },
  },
});
