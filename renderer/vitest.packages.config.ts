import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { uiResolve, uiRuntime, uiTestServer } from '@workspace/ui/vite';

export default defineConfig({
  resolve: uiResolve(import.meta.dirname, ['vitest', 'zod']),
  plugins: [uiRuntime(), react()],
  server: {
    fs: {
      allow: [
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../packages', import.meta.url)),
        fileURLToPath(new URL('../scripts', import.meta.url)),
        fileURLToPath(new URL('../spec', import.meta.url)),
      ],
    },
  },
  test: {
    alias: {
      mermaid: createRequire(new URL('../packages/session-views/package.json', import.meta.url)).resolve('mermaid'),
    },
    include: ['../packages/*/__tests__/**/*.test.{ts,tsx}'],
    setupFiles: ['../packages/test-setup.ts'],
    server: uiTestServer(),
  },
});
