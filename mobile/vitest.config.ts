import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// In-process Hub test rigs import `../backend/**`, whose dependencies (such as
// zod v4) live in `../backend/node_modules` rather than `mobile/node_modules`.
// Pin `zod` to backend's copy when present so Vitest never picks up an unrelated
// older `zod` from an ancestor directory outside the repository.
const backendZod = resolve(import.meta.dirname, '../backend/node_modules/zod');

export default defineConfig({
  plugins: [react()],
  ...(existsSync(backendZod) ? { resolve: { alias: { zod: backendZod } } } : {}),
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/__tests__/**/*.test.{ts,tsx}'],
  },
});
