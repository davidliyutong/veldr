// Real Electron native desktop behaviors:
//   1. Real `/api/m/local/download?...&dl=<id>` `will-download` tracking,
//      on-disk `downloads.json` persistence, spied `shell.showItemInFolder` &
//      `shell.openPath` arguments, and refusal to execute program/executable files.
//   2. Native Electron context menu (`Menu.prototype.popup`) placement and items
//      for both app-window editing fields and native browser `WebContentsView`s
//      (verifying `ownerWindow` resolves child views back to the main window).
//   3. Clear profile site data (`clearPartitionData`) against a local HTTP site
//      setting cookies + localStorage, covering both the Settings UI flow and
//      live-view auto-reload clearing.
//   4. Same-Web-App workspace switching anti-flicker: repeatedly switching
//      between two workspaces showing the same Web App keeps native views alive,
//      never drops visible native view count to 0 mid-switch, and avoids
//      redundant `setBounds` churn.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { expect, type Locator } from '../harness/fixtures';
import {
  ALICE,
  directLogin,
  evalInWebContents,
  guestViews,
  installSite,
  launchSite,
  newBrowserTab,
  test,
  visitSite,
} from '../harness/browserSite';
import { openWebAppSettings, saveWebApps, webApps } from '../harness/webApps';
import { waitFor } from '../harness/wait';
import { paths } from '../harness/paths';

test('diagnostic archive contains exactly the preview and is saved only on request', async ({ desktop }) => {
  await desktop.localReady();
  const dir = join(desktop.home.dir, 'diagnostic-download');
  mkdirSync(dir, { recursive: true });
  await desktop.saveDownloadsTo(dir);
  const file = join(dir, 'diagnostics.json.gz');
  const page = desktop.win;
  await page.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Output', exact: true }).click();
  await page.getByRole('button', { name: 'Review Diagnostics…' }).click();
  const preview = page.locator('.output-preview pre');
  await expect(preview).toContainText('"format": 1');
  const text = await preview.textContent();
  expect(text).not.toContain('"logs":');
  expect(text).not.toContain(desktop.home.dir);
  expect(existsSync(file)).toBe(false);
  await page.getByRole('button', { name: 'Save .gz', exact: true }).click();
  await expect(preview).toBeHidden();
  // Electron can create the destination before the gzip trailer reaches disk.
  const archive = await waitFor(() => gunzipSync(readFileSync(file)), { what: 'the complete diagnostics archive' });
  expect(archive.toString('utf8')).toBe(text);
});

test('real Electron will-download persists downloads.json, spies showItemInFolder/openPath, and refuses executables', async ({
  desktop,
}) => {
  test.setTimeout(120_000);
  await desktop.localReady();

  const savedDir = join(desktop.home.dir, 'saved-downloads');
  mkdirSync(savedDir, { recursive: true });
  await desktop.saveDownloadsTo(savedDir);

  const userDataDir = await desktop.app.evaluate(({ app }) => app.getPath('userData'));
  const downloadsJsonPath = join(userDataDir, 'downloads.json');

  // Create three real files in the workspace:
  //   1. Regular text file (openable)
  //   2. Shell script by program extension (.sh -> refused by openPath, shown in folder instead)
  //   3. Plain text file that we mark executable (+x) on disk after download (also refused on POSIX)
  const reportSrc = join(desktop.home.work, 'quarterly-report.txt');
  const scriptSrc = join(desktop.home.work, 'deploy-helper.sh');
  const execSrc = join(desktop.home.work, 'runnable-note.txt');
  writeFileSync(reportSrc, 'hello-download-record\n'.repeat(128), { mode: 0o644 });
  writeFileSync(scriptSrc, '#!/bin/sh\necho never-run\n', { mode: 0o644 });
  writeFileSync(execSrc, 'marked-executable-after-save\n', { mode: 0o644 });

  const reportId = 'dl_report_0123456789abcdef';
  const scriptId = 'dl_script_0123456789abcdef';
  const execId = 'dl_exec_0123456789abcdef00';

  const triggerDownload = async (filePath: string, dlId: string) => {
    const url = `/api/m/local/download?${new URLSearchParams({ path: filePath, dl: dlId })}`;
    await desktop.win.evaluate((href) => {
      const a = document.createElement('a');
      a.href = href;
      a.download = '';
      document.body.append(a);
      a.click();
      a.remove();
    }, url);
  };

  await triggerDownload(reportSrc, reportId);
  await triggerDownload(scriptSrc, scriptId);
  await triggerDownload(execSrc, execId);

  const savedReport = join(savedDir, 'quarterly-report.txt');
  const savedScript = join(savedDir, 'deploy-helper.sh');
  const savedExec = join(savedDir, 'runnable-note.txt');

  await waitFor(
    () =>
      existsSync(savedReport) &&
      existsSync(savedScript) &&
      existsSync(savedExec) &&
      readFileSync(savedReport, 'utf8') === readFileSync(reportSrc, 'utf8') &&
      readFileSync(savedScript, 'utf8') === readFileSync(scriptSrc, 'utf8') &&
      readFileSync(savedExec, 'utf8') === readFileSync(execSrc, 'utf8'),
    { what: 'all three real Electron downloads to finish on disk', timeout: 30_000 },
  );

  // Wait for DownloadRecords to persist all three entries into `downloads.json`.
  type SavedDoc = { v: number; records: Array<{ hub: string; id: string; path: string; at: number }> };
  const persisted = await waitFor(
    () => {
      if (!existsSync(downloadsJsonPath)) return undefined;
      try {
        const doc = JSON.parse(readFileSync(downloadsJsonPath, 'utf8')) as SavedDoc;
        const ids = new Set(doc.records.map((r) => r.id));
        return ids.has(reportId) && ids.has(scriptId) && ids.has(execId) ? doc : undefined;
      } catch {
        return undefined;
      }
    },
    { what: 'downloads.json persistence for all three downloads', timeout: 15_000 },
  );
  expect(persisted.v).toBe(1);
  expect(persisted.records.find((r) => r.id === reportId)).toMatchObject({ hub: 'local', path: savedReport });
  expect(persisted.records.find((r) => r.id === scriptId)).toMatchObject({ hub: 'local', path: savedScript });
  expect(persisted.records.find((r) => r.id === execId)).toMatchObject({ hub: 'local', path: savedExec });

  // Mark the third downloaded file executable on POSIX to test mode-bit refusal too.
  if (process.platform !== 'win32') chmodSync(savedExec, 0o755);

  // Spy on electron.shell.showItemInFolder and electron.shell.openPath in the
  // main process so no OS Finder / default app pops up on screen.
  await desktop.app.evaluate(({ shell }) => {
    const g = globalThis as unknown as {
      __e2eShellSpy?: {
        origShow: typeof shell.showItemInFolder;
        origOpen: typeof shell.openPath;
        shown: string[];
        opened: string[];
      };
    };
    const spy = {
      origShow: shell.showItemInFolder.bind(shell),
      origOpen: shell.openPath.bind(shell),
      shown: [] as string[],
      opened: [] as string[],
    };
    g.__e2eShellSpy = spy;
    shell.showItemInFolder = (p: string) => {
      spy.shown.push(p);
    };
    shell.openPath = async (p: string) => {
      spy.opened.push(p);
      return '';
    };
  });

  try {
    type DownloadsApi = {
      saved(ids: string[]): Promise<Array<{ id: string; path: string; open: boolean }>>;
      reveal(id: string): Promise<string>;
      open(id: string): Promise<string>;
    };

    const queried = await desktop.win.evaluate(
      (ids) => (window as unknown as { desktopShell: { downloads: DownloadsApi } }).desktopShell.downloads.saved(ids),
      [reportId, scriptId, execId, 'dl_unknown_0123456789abcdef'],
    );
    expect(queried).toEqual(
      expect.arrayContaining([
        { id: reportId, path: savedReport, open: true },
        { id: scriptId, path: savedScript, open: false },
        { id: execId, path: savedExec, open: process.platform === 'win32' },
      ]),
    );
    expect(queried).toHaveLength(3);

    // 1. Reveal plain file -> calls shell.showItemInFolder with exact saved path.
    const revealRes = await desktop.win.evaluate(
      (id) => (window as unknown as { desktopShell: { downloads: DownloadsApi } }).desktopShell.downloads.reveal(id),
      reportId,
    );
    expect(revealRes).toBe('shown');

    // 2. Open plain file -> calls shell.openPath with exact saved path.
    const openReportRes = await desktop.win.evaluate(
      (id) => (window as unknown as { desktopShell: { downloads: DownloadsApi } }).desktopShell.downloads.open(id),
      reportId,
    );
    expect(openReportRes).toBe('opened');

    // 3. Open .sh script -> refused as 'program', shown in folder instead of openPath!
    const openScriptRes = await desktop.win.evaluate(
      (id) => (window as unknown as { desktopShell: { downloads: DownloadsApi } }).desktopShell.downloads.open(id),
      scriptId,
    );
    expect(openScriptRes).toBe('program');

    // 4. On POSIX, open +x executable file -> refused as 'program', shown in folder instead!
    if (process.platform !== 'win32') {
      const openExecRes = await desktop.win.evaluate(
        (id) => (window as unknown as { desktopShell: { downloads: DownloadsApi } }).desktopShell.downloads.open(id),
        execId,
      );
      expect(openExecRes).toBe('program');
    }

    // 5. Unknown id -> refused without invoking OS shell methods.
    const unknownRes = await desktop.win.evaluate(async () => {
      const d = (window as unknown as { desktopShell: { downloads: DownloadsApi } }).desktopShell.downloads;
      return { reveal: await d.reveal('dl_unknown_0123456789abcdef'), open: await d.open('dl_unknown_0123456789abcdef') };
    });
    expect(unknownRes).toEqual({ reveal: 'unknown', open: 'unknown' });

    const calls = await desktop.app.evaluate(() => {
      const spy = (globalThis as unknown as { __e2eShellSpy?: { shown: string[]; opened: string[] } }).__e2eShellSpy;
      return { shown: spy?.shown ?? [], opened: spy?.opened ?? [] };
    });
    expect(calls.opened).toEqual([savedReport]);
    expect(calls.shown).toEqual(process.platform !== 'win32' ? [savedReport, savedScript, savedExec] : [savedReport, savedScript]);
  } finally {
    await desktop.app.evaluate(({ shell }) => {
      const g = globalThis as unknown as {
        __e2eShellSpy?: { origShow: typeof shell.showItemInFolder; origOpen: typeof shell.openPath };
      };
      if (g.__e2eShellSpy) {
        shell.showItemInFolder = g.__e2eShellSpy.origShow;
        shell.openPath = g.__e2eShellSpy.origOpen;
        delete g.__e2eShellSpy;
      }
    });
  }
});

test('native Electron context menu placement anchors to the owner window and frame with expected items', async ({ desktop, site }) => {
  test.setTimeout(120_000);
  await desktop.localReady();

  // Spy on Menu.prototype.popup in Electron main process so no OS popup blocks execution.
  type Popup = { windowId?: number; hasFrame: boolean; frameUrl: string; labels: string[] };
  await desktop.app.evaluate(({ Menu }) => {
    const calls: Popup[] = [];
    const orig = Menu.prototype.popup;
    (globalThis as unknown as { __e2eMenuSpy: { orig: typeof orig; calls: Popup[] } }).__e2eMenuSpy = { orig, calls };
    Menu.prototype.popup = function (
      this: { items: Array<{ label: string }> },
      opts?: { window?: { id: number }; frame?: { url?: string } },
    ) {
      calls.push({
        windowId: opts?.window?.id,
        hasFrame: Boolean(opts?.frame),
        frameUrl: opts?.frame?.url ?? '',
        labels: this.items.map((item) => item.label),
      });
    };
  });

  try {
    const mainWinId = await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.id);
    expect(typeof mainWinId).toBe('number');
    const checkMenu = async (what: string, labels: string[]) => {
      const popup = await waitFor(
        () =>
          desktop.app.evaluate(() => (globalThis as unknown as { __e2eMenuSpy: { calls: Popup[] } }).__e2eMenuSpy.calls.splice(0).at(-1)),
        { what, timeout: 10_000 },
      );
      expect(popup.windowId).toBe(mainWinId);
      expect(popup.hasFrame).toBe(true);
      expect(popup.labels).toEqual(expect.arrayContaining(labels));
      return popup;
    };

    const addr = await newBrowserTab(desktop.win);
    await addr.fill('https://example.com');
    await addr.click({ button: 'right' });
    await checkMenu('address field menu', ['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select All']);

    // Right-click the page and an external link in the same native child view.
    const view = await visitSite(desktop, site, addr);

    const rightClickInView = async (target: 'blank-area' | 'ext-link') => {
      const [x, y] = await evalInWebContents<[number, number]>(
        desktop,
        view.id,
        `(() => {
          const rect = document.getElementById('${target}').getBoundingClientRect();
          return [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
        })()`,
      );
      await desktop.app.evaluate(
        ({ webContents }, [id, px, py]) => {
          const wc = webContents.fromId(id);
          if (!wc) throw new Error(`WebContents ${id} gone`);
          wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
          wc.sendInputEvent({ type: 'mouseDown', button: 'right', x: px, y: py, clickCount: 1 });
          wc.sendInputEvent({ type: 'mouseUp', button: 'right', x: px, y: py, clickCount: 1 });
        },
        [view.id, x, y] as const,
      );
    };

    await rightClickInView('blank-area');
    const pagePopup = await checkMenu('page menu', ['Back', 'Forward', 'Reload', 'Inspect']);
    expect(pagePopup.frameUrl).toContain(`:${site.port}/`);

    await rightClickInView('ext-link');
    await checkMenu('link menu', ['Open Link in System Browser', 'Copy Link', 'Inspect']);
  } finally {
    await desktop.app.evaluate(({ Menu }) => {
      const g = globalThis as unknown as { __e2eMenuSpy?: { orig: typeof Menu.prototype.popup } };
      if (g.__e2eMenuSpy) {
        Menu.prototype.popup = g.__e2eMenuSpy.orig;
        delete g.__e2eMenuSpy;
      }
    });
  }
});

test('a broken Web Apps catalog pauses saves without losing the open profile draft', async ({ desktop }) => {
  await desktop.localReady();
  await saveWebApps(desktop, {
    profiles: [{ id: 'work', name: 'Work', color: 'blue' }],
    apps: [],
  });
  const path = join(desktop.home.dir, `.${paths.slug}-${desktop.home.name}`, 'web-apps.json');
  const original = readFileSync(path);
  const settings = await openWebAppSettings(desktop.win);
  const work = settings.getByTestId('webapps-select-profile-work');
  await expect(work).toBeVisible();
  await settings.getByTestId('webapps-add-profile').click();
  const form = settings.getByTestId('webapps-profile-form');
  const name = form.locator('input[type=text]').first();
  const save = form.locator('button[type=submit]');
  const retry = settings.getByTestId('webapps-settings').locator('[data-action=retry]');
  await name.fill('Draft');
  await expect(save).toBeEnabled();
  try {
    writeFileSync(path, '{');
    await expect(retry).toBeVisible({ timeout: 15000 });
    await expect(save).toBeDisabled();
    await expect(work).toBeVisible();
    await expect(name).toHaveValue('Draft');
    expect(readFileSync(path, 'utf8')).toBe('{');
  } finally {
    writeFileSync(path, original);
  }
  await expect(retry).toBeHidden({ timeout: 15000 });
  await expect(save).toBeEnabled();
  await expect(name).toHaveValue('Draft');
  await save.click();
  await expect(form).toBeHidden();
  const doc = await webApps(desktop);
  expect(doc.profiles.map((p) => p.name).sort()).toEqual(['Draft', 'Work']);
});

test('clear profile site data (clearPartitionData) wipes cookies and localStorage via UI and while visible', async ({ desktop, site }) => {
  test.setTimeout(150_000);
  await desktop.localReady();
  await installSite(desktop, site, [ALICE]);

  const expectState = (user: string, ls: string) =>
    expect
      .poll(async () => (await guestViews(desktop, site)).find((v) => v.partition.includes('profile-alice')), {
        timeout: 25_000,
      })
      .toMatchObject({ user, ls });

  const seedState = async (marker: string) => {
    const view = await launchSite(desktop, site, 'alice');
    await expectState('anonymous', 'empty');
    await evalInWebContents(desktop, view.id, `localStorage.setItem('site_marker', ${JSON.stringify(marker)})`);
    await directLogin(desktop, view.id, 'alice');
    await expectState('alice', marker);

    // Wait for a new document so reading the old one cannot prove persistence.
    await desktop.app.evaluate(async ({ webContents }, id) => {
      const wc = webContents.fromId(id);
      if (!wc) throw new Error(`WebContents ${id} gone`);
      await new Promise<void>((resolve) => {
        wc.once('did-finish-load', () => resolve());
        wc.reload();
      });
    }, view.id);
    await expectState('alice', marker);
  };

  // Settings hides the guest and clears its data. Reopening must show a clean profile.
  await seedState('secret-from-pass-1');
  const settings = await openWebAppSettings(desktop.win);
  await settings.getByTestId('webapps-select-profile-alice').click();
  await settings.getByTestId('webapps-profile-detail').getByRole('button', { name: 'Clear Site Data' }).click();
  const confirm = desktop.win.getByRole('dialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Clear Site Data' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(desktop.win.locator('[data-toasts]')).toContainText('Alice');

  // The next launch verifies the Settings clear before reseeding. This time
  // clear the visible guest directly and wait for it to reload itself.
  await seedState('secret-from-pass-2');
  const { digest, rev } = await webApps(desktop);
  const cleared = await desktop.win.evaluate(
    (target) => {
      const { profiles } = (window as unknown as { desktopShell: { profiles: { clearData(value: typeof target): Promise<boolean> } } })
        .desktopShell;
      return profiles.clearData(target);
    },
    { profileId: 'alice', digest, rev },
  );
  expect(cleared).toBe(true);
  await expectState('anonymous', 'empty');
});

test('switching repeatedly between two workspaces showing the same Web App avoids hide/flicker and setBounds churn', async ({
  desktop,
  site,
}) => {
  test.setTimeout(150_000);
  await desktop.localReady();
  await installSite(desktop, site);
  const aliceView = await launchSite(desktop, site, 'alice');

  // Open the same Web App in Bob's profile in a second workspace.
  const localMachine = desktop.win.locator('.machine').first();
  const selected = localMachine.locator('.ws-item.selected[data-ws-id]');
  const aliceWs = await selected.getAttribute('data-ws-id');
  expect(aliceWs).toBeTruthy();
  await localMachine.locator('.machine-label').click({ button: 'right' });
  await desktop.win.getByRole('menuitem', { name: 'New Workspace…' }).click();
  const wsDialog = desktop.win.getByRole('dialog');
  await wsDialog.getByLabel('Name').fill('ws-two');
  await wsDialog.getByRole('button', { name: 'Create' }).click();
  await expect(wsDialog).toHaveCount(0);
  await expect(localMachine.locator('.ws-item.selected')).toContainText('ws-two');
  // Let the initial terminal settle before opening the Web App.
  await expect(desktop.win.locator('[role="tablist"] [role="tab"]')).toHaveCount(1, { timeout: 15_000 });

  const bobView = await launchSite(desktop, site, 'bob');

  // Switch back to Workspace 1 once so both views have settled initial bounds.
  const ws1 = localMachine.locator(`.ws-item[data-ws-id="${aliceWs}"]`);
  const ws2 = localMachine.locator('.ws-item[data-ws-id]').filter({ hasText: 'ws-two' });
  const switchWorkspace = async (target: Locator, visible: number, hidden: number, timeout = 10_000) => {
    await target.click();
    await expect(target).toHaveClass(/selected/);
    await waitFor(
      () =>
        desktop.app.evaluate(
          ({ BrowserWindow }, [visId, hidId]) => {
            const children = (BrowserWindow.getAllWindows()[0]?.contentView.children ?? []) as Array<{
              webContents?: { id: number };
              getVisible?: () => boolean;
            }>;
            const showing = (id: number) => children.find((c) => c.webContents?.id === id)?.getVisible?.();
            return showing(visId) && !showing(hidId);
          },
          [visible, hidden] as const,
        ),
      { what: `workspace switch settling with view ${visible} visible`, timeout },
    );
  };
  await switchWorkspace(ws1, aliceView.id, bobView.id, 20_000);

  // Instrument `setVisible` and `setBounds` on both live WebContentsViews in main process
  // to record exact transition ordering and visible-view count across repeated switches.
  type ViewEvent = { wcId: number; op: 'setVisible' | 'setBounds'; value: unknown; visibleAfter: number };
  type Main = typeof globalThis & { __e2eFlickerSpy?: { trace: ViewEvent[]; restore(): void } };
  await desktop.app.evaluate(
    ({ BrowserWindow }, [aId, bId]) => {
      const win = BrowserWindow.getAllWindows()[0];
      type RectLike = { x: number; y: number; width: number; height: number };
      type ViewLike = {
        webContents?: { id: number };
        getVisible(): boolean;
        setVisible(v: boolean): void;
        setBounds(b: RectLike): void;
      };
      const children = (win?.contentView?.children ?? []) as unknown as ViewLike[];
      const views = new Map<number, ViewLike>();
      for (const c of children) {
        if (c.webContents?.id === aId || c.webContents?.id === bId) views.set(c.webContents.id, c);
      }
      if (views.size !== 2) throw new Error(`expected 2 child views, found ${views.size}`);
      const visible = new Set<number>();
      const trace: ViewEvent[] = [];
      const reset: Array<() => void> = [];
      for (const [wcId, view] of views) {
        if (view.getVisible()) visible.add(wcId);
        const { setVisible, setBounds } = view;
        reset.push(() => Object.assign(view, { setVisible, setBounds }));
        view.setVisible = (value) => {
          setVisible.call(view, value);
          if (value) visible.add(wcId);
          else visible.delete(wcId);
          trace.push({ wcId, op: 'setVisible', value, visibleAfter: visible.size });
        };
        view.setBounds = (value) => {
          setBounds.call(view, value);
          trace.push({ wcId, op: 'setBounds', value, visibleAfter: visible.size });
        };
      }
      (globalThis as Main).__e2eFlickerSpy = { trace, restore: () => reset.forEach((restore) => restore()) };
    },
    [aliceView.id, bobView.id] as const,
  );

  try {
    for (let i = 0; i < 2; i++) {
      await switchWorkspace(ws2, bobView.id, aliceView.id);
      await switchWorkspace(ws1, aliceView.id, bobView.id);
    }

    const trace = await desktop.app.evaluate(() => (globalThis as Main).__e2eFlickerSpy!.trace);

    const visEvents = trace.filter((e) => e.op === 'setVisible');
    const boundsEvents = trace.filter((e) => e.op === 'setBounds');

    // 4 workspace switches -> at least 4 show + 4 hide transitions recorded.
    expect(visEvents.length).toBeGreaterThanOrEqual(8);
    // The incoming view must appear before the outgoing view hides.
    const zeroGaps = visEvents.filter((e) => e.visibleAfter === 0);
    expect(zeroGaps, `blank-frame gap trace: ${JSON.stringify(visEvents)}`).toEqual([]);
    // Bounds caching invariant: after initial layout, repeated switches at the same geometry
    // do not churn `setBounds` on every toggle.
    expect(boundsEvents.length).toBeLessThanOrEqual(1);

    // Both native WebContentsViews stayed alive with the exact same WebContents IDs (zero recreations).
    const after = await guestViews(desktop, site);
    expect(after.map((v) => v.id)).toEqual(expect.arrayContaining([aliceView.id, bobView.id]));
  } finally {
    await desktop.app.evaluate(() => {
      const main = globalThis as Main;
      main.__e2eFlickerSpy?.restore();
      delete main.__e2eFlickerSpy;
    });
  }
});
