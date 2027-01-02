import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { uiResolve, uiRuntime, uiTestServer } from '@workspace/ui/vite';

const compilerPreset = reactCompilerPreset();
const compilerPlugin = babel({
  parallel: true,
  include: /[\\/]packages[\\/](?:ui|session-views)[\\/]src[\\/].*\.(?:ts|tsx)$/,
  presets: [
    {
      ...compilerPreset,
      rolldown: {
        ...compilerPreset.rolldown,
        applyToEnvironmentHook: (env) => env.config.consumer === 'client' || Boolean(process.env.VITEST),
      },
    },
  ],
});

export default defineConfig({
  resolve: uiResolve(import.meta.dirname, ['vitest', 'zod']),
  plugins: [uiRuntime(), react(), compilerPlugin],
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
