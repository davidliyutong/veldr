import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // One React and one copy of the icons for the portal and the web UI's kit
  // it draws with (vite.config.ts).
  resolve: {
    dedupe: ['react', 'react-dom', 'lucide-react'],
    alias: [
      {
        find: /^use-sync-external-store\/shim(\/index\.js)?$/,
        replacement: fileURLToPath(new URL('./src/__tests__/syncExternalStoreShim.ts', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/__tests__/**/*.test.{ts,tsx}'],
    setupFiles: ['src/__tests__/setup.ts'],
    // React Aria and zustand, which the kit imports from ../../web/
    // node_modules, go through Vite as the kit does, so that the React they
    // import is the portal's (resolve.dedupe); left to Node they would load
    // the copy beside them, and their hooks would run on a React that
    // renders nothing.
    server: {
      deps: {
        inline: [/[\\/]react-aria[\\/]/, /[\\/]react-stately[\\/]/, /[\\/]use-sync-external-store[\\/]/, /[\\/]zustand[\\/]/],
      },
    },
  },
});
