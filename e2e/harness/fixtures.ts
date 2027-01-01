// The tests' fixtures (Electron Remote Mode, PLAN.md §2.2):
//   - One worker-scoped Electron desktop instance (`workerDesktop`) per
//     Playwright worker (with its built-in local Hub for UI-side state).
//   - One isolated headless backend Hub (`instance`, `e2e-<random>`) per test,
//     listening ONLY on `client.sock` (zero TCP ports).
//   - Auto-pairing via `client.sock`: `remoteClient` / `app` resets local
//     UI-side state before each test, pairs the Electron app with `instance`,
//     switches its main window into `persist:hub-<hubId>`, and cleans up on
//     teardown (before `instance` stops).
//   - Tests that mutate UI settings or Web Apps can set `appOptions: { isolated: true }`
//     (or use the standalone `desktop` fixture) to run an isolated Electron app.
//   - A test that needs its windows' `Date` fixed sets `appOptions.fixedTime`,
//     which runs it in an app of its own: Playwright's clock holds for every
//     window of an app and cannot be taken back. The shared app's clock is
//     the real one; a test that finds it otherwise fails.
//   - `term` speaks `/api/v1/term` over hublink (`client.sock` + Noise IK).

import { test as base, expect, type Page } from '@playwright/test';
export type { Locator, Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { Desktop, desktopUnavailable, type DesktopOptions, type PairedRemote } from './desktop';
import { processesOf } from './home';
import { Instance } from './instance';
import { SSHMachine, sshUnavailable } from './sshd';
import { TermClient } from './term';
import { waitFor } from './wait';

export interface AppOptions {
  /** Launch a dedicated isolated Electron instance for this test (e.g. when
   * mutating UI settings, keybindings, or Web Apps) instead of sharing the
   * worker's Electron instance. */
  isolated?: boolean;
  /** Extra settings for an isolated Electron app's built-in Hub (implies isolated). */
  desktopSettings?: Record<string, unknown>;
  /** Extra env vars for an isolated Electron app (implies isolated). */
  desktopEnv?: Record<string, string>;
  /** The time (ms since the epoch) at which `Date` stands in the app's
   * windows from its launch on, its timers running (Playwright's
   * `clock.setFixedTime`): for data dated at a fixed time. Implies
   * isolated. */
  fixedTime?: number;
}

export interface RemoteClient extends PairedRemote {
  readonly desktop: Desktop;
  readonly win: Page;
  /** Opens a program window (`/m/<m>/gui/<id>`) in Electron's remote Hub session. */
  openGuiWindow(m: string, id: number, opts?: { width?: number; height?: number }): Promise<Page>;
  /** Sets a UI-owned setting on the Electron app's built-in local Hub. */
  setUiSetting(key: string, value: unknown): Promise<void>;
  /** Replaces keybindings on the Electron app's built-in local Hub. */
  setKeybindings(rules: unknown[]): Promise<void>;
}

interface WorkerDesktopPool {
  acquire(): Promise<Desktop>;
  invalidate(): Promise<void>;
}

interface WorkerFixtures {
  /** Launches worker-scoped & standalone Electron apps in 2000×1141 screenshot mode. */
  desktopScreenshotMode: boolean;
  /** Shared Electron desktop instance reused across tests in one Playwright worker. */
  workerDesktop: WorkerDesktopPool;
}

interface TestFixtures {
  instance: Instance;
  /** What the instance fixture launches with (test.use). */
  instanceOptions: {
    settings?: Record<string, unknown>;
    codeServerSeed?: string;
    args?: readonly string[];
    prepare?: (instance: Instance) => void;
    executable?: string;
    terminalCore?: boolean;
    preseed?: boolean;
  };
  term: TermClient;
  /** Options controlling the Electron remote-mode `app` / `remoteClient` fixture. */
  appOptions: AppOptions;
  /** Connected Electron remote-mode handle paired to `instance`. */
  remoteClient: RemoteClient;
  /** The Electron remote window connected to `instance`, ready for interaction. */
  app: Page;
  /** An SSH machine in a container for the instance (harness/sshd.ts);
   * the test skips without Docker. */
  sshd: SSHMachine;
  /** What the SSH fixture launches (test.use). */
  sshdOptions: { image?: string; trusted?: boolean };
  /** What the standalone desktop fixture launches the app with (test.use). */
  desktopOptions: DesktopOptions;
  /** Standalone all-in-one desktop app on an instance of its own (harness/desktop.ts). */
  desktop: Desktop;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  desktopScreenshotMode: [false, { option: true, scope: 'worker' }],
  workerDesktop: [
    async ({ desktopScreenshotMode }, use) => {
      const screenshotMode = desktopScreenshotMode || process.env.E2E_SCREENSHOT_MODE === '1';
      let instance: Desktop | undefined;
      const pool: WorkerDesktopPool = {
        async acquire(): Promise<Desktop> {
          if (instance && !instance.isAlive()) {
            await instance.close().catch(() => {});
            instance = undefined;
          }
          if (!instance) {
            instance = await Desktop.launch({ screenshotMode });
          }
          return instance;
        },
        async invalidate(): Promise<void> {
          if (instance) {
            const old = instance;
            instance = undefined;
            await old.close().catch(() => {});
          }
        },
      };
      try {
        await use(pool);
      } finally {
        await pool.invalidate();
      }
    },
    { scope: 'worker' },
  ],

  instanceOptions: [{}, { option: true }],
  instance: async ({ instanceOptions }, use, info) => {
    const inst = await Instance.start(instanceOptions);
    try {
      await use(inst);
    } finally {
      if (info.status !== info.expectedStatus) {
        await info.attach('hub.log', { body: inst.logs(), contentType: 'text/plain' });
        writeFileSync(info.outputPath('hub.log'), inst.logs());
      }
      await inst.stop();
    }
  },

  sshdOptions: [{}, { option: true }],
  sshd: async ({ instance, sshdOptions }, use, info) => {
    const why = sshUnavailable();
    info.skip(!!why, why);
    const m = await SSHMachine.start(instance, sshdOptions);
    try {
      await use(m);
    } finally {
      if (info.status !== info.expectedStatus) {
        const log = await m.root('cat /var/log/sshd.log').catch((e) => String(e));
        await info.attach('sshd.log', { body: log, contentType: 'text/plain' });
        // The machine's nodes' logs (in its host directories) and processes.
        const nodes = await m.root('cat /home/*/.*/hosts/*/node.log 2>&1; ps -o pid,args').catch((e) => String(e));
        await info.attach('machine.log', { body: nodes, contentType: 'text/plain' });
        writeFileSync(info.outputPath('machine.log'), nodes);
      }
      await m.remove();
    }
  },

  desktopOptions: [{}, { option: true }],
  desktop: async ({ desktopOptions, desktopScreenshotMode }, use, info) => {
    const why = desktopUnavailable();
    info.skip(!!why, why);
    const screenshotMode = desktopOptions.screenshotMode ?? (desktopScreenshotMode || process.env.E2E_SCREENSHOT_MODE === '1');
    const d = await Desktop.launch({ ...desktopOptions, screenshotMode });
    try {
      await use(d);
    } finally {
      if (info.status !== info.expectedStatus) {
        await info.attach('app.log', { body: d.logs(), contentType: 'text/plain' });
        writeFileSync(info.outputPath('app.log'), d.logs());
      }
      await d.close();
    }
  },

  term: async ({ instance }, use) => {
    await instance.ensureTerminalCore();
    const t = new TermClient(instance);
    await use(t);
    t.close();
  },

  appOptions: [{}, { option: true }],
  remoteClient: async ({ instance, appOptions, workerDesktop, desktopScreenshotMode }, use, info) => {
    const why = desktopUnavailable();
    info.skip(!!why, why);
    const screenshotMode = desktopScreenshotMode || process.env.E2E_SCREENSHOT_MODE === '1';
    const isolated = Boolean(
      appOptions.isolated || appOptions.desktopSettings || appOptions.desktopEnv || appOptions.fixedTime !== undefined,
    );
    const d = isolated
      ? await Desktop.launch({
          screenshotMode,
          settings: appOptions.desktopSettings,
          env: appOptions.desktopEnv,
        })
      : await workerDesktop.acquire();

    let paired: (PairedRemote & { win: Page }) | undefined;
    let failed = false;
    try {
      if (appOptions.fixedTime !== undefined) await d.app.context().clock.setFixedTime(appOptions.fixedTime);
      if (!isolated) {
        await d.resetUiState({ screenshotMode });
      }
      paired = await d.connectRemote(instance, { name: screenshotMode ? 'Lab Hub' : instance.name });
      if (!isolated) {
        // The shared app runs on the real clock, whichever tests ran before.
        const skew = (await paired.win.evaluate(() => Date.now())) - Date.now();
        if (Math.abs(skew) > 60_000) {
          // The next test gets a new app.
          await workerDesktop.invalidate();
          throw new Error(`the shared desktop app's clock is ${skew} ms off: a test fixed it; give that test appOptions.fixedTime`);
        }
      }
      const client: RemoteClient = {
        desktop: d,
        win: paired.win,
        hubId: paired.hubId,
        target: paired.target,
        devicePubkey: paired.devicePubkey,
        openGuiWindow: (m, id, opts) => d.openGuiWindow(m, id, opts),
        setUiSetting: (key, value) => d.setUiSetting(key, value),
        setKeybindings: (rules) => d.setKeybindings(rules),
      };
      await use(client);
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      if (failed || info.status !== info.expectedStatus) {
        await info.attach('app.log', { body: d.logs(), contentType: 'text/plain' });
        writeFileSync(info.outputPath('app.log'), d.logs());
        const shotWin = paired?.win ?? d.win;
        if (shotWin && !shotWin.isClosed()) {
          const shotPath = info.outputPath('failure.png');
          await shotWin
            .screenshot({ path: shotPath })
            .then(() => info.attach('failure.png', { path: shotPath, contentType: 'image/png' }))
            .catch(() => {});
        }
      }
      let deferredRemoval = false;
      if (isolated) {
        if (paired) d.unregisterRemoteTarget(paired.target);
        await d.close();
      } else if (paired) {
        try {
          await d.disconnectRemote(paired.hubId, paired.target, { deferRemoval: true });
          deferredRemoval = d.activeHubId === paired.hubId;
        } catch {
          // If the shared worker Electron became unresponsive, drop it so the
          // next test gets a clean Electron instance.
          await workerDesktop.invalidate();
        }
      } else if (failed) {
        // Setup failed before pairing completed (e.g., local Hub unhealthy or
        // switchHub left main window on a broken page): recycle the worker app.
        await workerDesktop.invalidate();
      }
      // Wait briefly for any `<slug> dial` process spawned for this instance to
      // exit before `instance.stop()` checks `processesOf(instance.home)`.
      // When removal is deferred, `instance.stop()` closes `client.sock` next,
      // terminating `dial` immediately, and `home.remove()` enforces zero leftovers.
      if (!deferredRemoval) {
        await waitFor(() => processesOf(instance.home).every((p) => !p.command.includes(' dial ')), {
          what: 'remote dial child to exit',
          timeout: 5_000,
        }).catch(() => {});
      }
    }
  },

  app: async ({ remoteClient }, use) => {
    await use(remoteClient.win);
  },
});

export { expect };
