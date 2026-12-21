import { defineConfig } from '@playwright/test';
import { base } from './playwright.config';

// Drives the real Electron desktop app in deterministic screenshot mode
// (2000×1141 content area, opaque material, --force-device-scale-factor=1)
// paired to isolated demo backend Hubs via `client.sock`.
export default defineConfig({
  ...base,
  testDir: './screenshots',
  globalSetup: './screenshots/global-setup.ts',
  reporter: [['list'], ['./screenshots/publish.ts']],
  timeout: 240_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  outputDir: `../dist/e2e/screenshots-results/${process.pid}`,
  use: {
    ...base.use,
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  },
});
