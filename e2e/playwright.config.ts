import { defineConfig } from '@playwright/test';

// Every test starts an isolated headless backend Hub on `client.sock`
// (harness/instance.ts) and drives it through a worker-scoped Electron desktop
// app in remote mode (harness/desktop.ts, harness/fixtures.ts), so tests run
// in parallel without any Hub TCP listener or browser Chromium pages.
export default defineConfig({
  testDir: './tests',
  globalSetup: './harness/global-setup.ts',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: '../dist/e2e/report' }]] : 'list',
  outputDir: '../dist/e2e/results',
  use: {
    locale: 'en-US',
    timezoneId: 'UTC',
  },
});
