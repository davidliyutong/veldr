import { defineConfig } from '@playwright/test';

// Every test starts an isolated headless backend Hub on `client.sock`
// (harness/instance.ts) and drives it through a worker-scoped Electron desktop
// app in remote mode (harness/desktop.ts, harness/fixtures.ts), so tests run
// in parallel without any Hub TCP listener or browser Chromium pages.
// Results and the report go into the run's build directory (E2E_DIR,
// harness/paths.ts), so runs with their own do not clear each other's.
const out = process.env.E2E_DIR || '../dist/e2e';

export const base = defineConfig({
  globalSetup: './harness/global-setup.ts',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: `${out}/report` }]] : 'list',
  outputDir: `${out}/results`,
  use: {
    locale: 'en-US',
    timezoneId: 'UTC',
  },
});

// Playwright walks each testDir before applying testMatch. Keep discovery
// inside these two trees so it never descends into builds or worktrees.
export default defineConfig({
  ...base,
  respectGitIgnore: true,
  projects: [
    { testDir: './tests', testMatch: '**/e2e/tests/*.spec.ts' },
    { testDir: '../plugins', testMatch: '**/plugins/*/tests/*.spec.ts' },
  ],
});
