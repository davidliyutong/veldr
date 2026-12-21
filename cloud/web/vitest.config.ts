import { uiResolve, uiTestServer } from '@workspace/ui/vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: uiResolve(import.meta.dirname),
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/__tests__/**/*.test.{ts,tsx}'],
    setupFiles: ['src/__tests__/setup.ts'],
    server: uiTestServer(),
  },
});
