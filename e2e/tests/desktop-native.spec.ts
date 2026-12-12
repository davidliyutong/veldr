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
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Desktop } from '../harness/desktop';
import { expect, test } from '../harness/fixtures';
import { waitFor } from '../harness/wait';

interface LocalSite {
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

/** Local zero-network HTTP site with session cookie, localStorage reflection,
 * and an external link for native context-menu testing. */
async function startLocalTestSite(): Promise<LocalSite> {
  const sessions = new Map<string, string>();
  const cookieOf = (req: IncomingMessage, name: string): string | undefined => {
    const raw = req.headers.cookie ?? '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return undefined;
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/login') {
      const user = (url.searchParams.get('user') ?? 'alice').trim();
      const sid = randomBytes(12).toString('hex');
      sessions.set(sid, user);
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `sid=${encodeURIComponent(sid)}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      const sid = cookieOf(req, 'sid');
      const user = sid ? (sessions.get(sid) ?? 'anonymous') : 'anonymous';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html>
<html>
<head><title>Native Test Site</title></head>
<body style="margin:0;padding:24px;font-family:sans-serif;min-height:100vh;">
  <div id="user">${user}</div>
  <div id="ls"></div>
  <p style="margin-top:24px;"><a id="ext-link" href="https://example.com/docs" style="display:inline-block;padding:12px 24px;">Example Link</a></p>
  <div id="blank-area" style="margin-top:40px;width:240px;height:120px;">Plain background</div>
  <script>
    document.getElementById('ls').textContent = localStorage.getItem('site_marker') ?? 'empty';
  </script>
</body>
</html>`);
      return;
    }
    res.writeHead(404).end('not found');
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  let server6: Server | undefined;
  try {
    const s6 = createServer(handler);
    await new Promise<void>((resolve, reject) => {
      s6.once('error', reject);
      s6.listen(port, '::1', () => {
        s6.off('error', reject);
        resolve();
      });
    });
    server6 = s6;
  } catch {
    // IPv4-only environment
  }

  return {
    port,
    baseUrl: `http://localhost:${port}/`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (server6) await new Promise<void>((resolve) => server6!.close(() => resolve()));
    },
  };
}

interface GuestViewInfo {
  id: number;
  url: string;
  partition: string;
  user: string;
  ls: string;
}

async function guestViews(desktop: Desktop, port: number): Promise<GuestViewInfo[]> {
  return desktop.app.evaluate(async ({ webContents }, targetPort) => {
    const out: Array<{ id: number; url: string; partition: string; user: string; ls: string }> = [];
    for (const wc of webContents.getAllWebContents()) {
      const raw = wc.getURL();
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        continue;
      }
      const host = parsed.hostname.toLowerCase();
      if ((host !== 'localhost' && host !== '127.0.0.1') || Number(parsed.port) !== targetPort) continue;
      const partition = wc.session.storagePath ?? '';
      const info = await wc
        .executeJavaScript(
          `(() => ({
              user: document.querySelector('#user')?.textContent?.trim() ?? '',
              ls: document.querySelector('#ls')?.textContent?.trim() ?? '',
            }))()`,
        )
        .catch(() => ({ user: '', ls: '' }));
      out.push({ id: wc.id, url: raw, partition, ...info });
    }
    return out;
  }, port);
}

async function evalInWebContents<T>(desktop: Desktop, wcId: number, script: string): Promise<T> {
  return desktop.app.evaluate(
    async ({ webContents }, [id, code]) => {
      const wc = webContents.fromId(id);
      if (!wc) throw new Error(`WebContents ${id} not found`);
      return (await wc.executeJavaScript(code)) as T;
    },
    [wcId, script] as const,
  );
}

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

test('native Electron context menu placement anchors to the owner window and frame with expected items', async ({ desktop }) => {
  test.setTimeout(120_000);
  await desktop.localReady();
  const site = await startLocalTestSite();

  // Spy on Menu.prototype.popup in Electron main process so no OS popup blocks execution.
  await desktop.app.evaluate(({ Menu }) => {
    type PopupRec = {
      windowId?: number;
      hasFrame: boolean;
      frameUrl: string;
      items: Array<{ label: string; role?: string; type: string; enabled: boolean }>;
    };
    const g = globalThis as unknown as {
      __e2eMenuSpy?: { orig: typeof Menu.prototype.popup; calls: PopupRec[] };
    };
    const orig = Menu.prototype.popup;
    const calls: PopupRec[] = [];
    g.__e2eMenuSpy = { orig, calls };
    type MenuLike = {
      items: Array<{ label: string; role?: string; type: string; enabled: boolean }>;
    };
    Menu.prototype.popup = function (this: MenuLike, opts?: { window?: { id: number }; frame?: { url?: string } }) {
      calls.push({
        windowId: opts?.window?.id,
        hasFrame: Boolean(opts?.frame),
        frameUrl: opts?.frame?.url ?? '',
        items: this.items.map((item) => ({
          label: item.label,
          ...(item.role ? { role: item.role } : {}),
          type: item.type,
          enabled: item.enabled,
        })),
      });
    };
  });

  try {
    const mainWinId = await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.id);
    expect(typeof mainWinId).toBe('number');

    // 1. App window editing context menu: open a Browser tab and right-click `.browser-address` input.
    await desktop.win.locator('[data-new-tab-kinds]').first().click();
    await desktop.win.getByRole('menuitem', { name: 'Browser' }).click();
    const addr = desktop.win.locator('.browser-address');
    await expect(addr).toBeVisible();
    await addr.fill('https://example.com');
    await addr.click({ button: 'right' });

    type PopupRec = {
      windowId?: number;
      hasFrame: boolean;
      frameUrl: string;
      items: Array<{ label: string; role?: string; type: string; enabled: boolean }>;
    };
    const appPopup = await waitFor(
      async () => {
        const list = await desktop.app.evaluate(
          () => (globalThis as unknown as { __e2eMenuSpy?: { calls: PopupRec[] } }).__e2eMenuSpy?.calls ?? [],
        );
        return list.length >= 1 ? list[list.length - 1] : undefined;
      },
      { what: 'app window native context menu popup', timeout: 10_000 },
    );
    expect(appPopup.windowId).toBe(mainWinId);
    expect(appPopup.hasFrame).toBe(true);
    expect(appPopup.items.map((i) => i.label)).toEqual(expect.arrayContaining(['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select All']));

    // 2. Native Browser WebContentsView context menu: navigate to our local test site
    //    and right-click both blank background and the external link inside the child view.
    await addr.fill(site.baseUrl);
    await addr.press('Enter');
    const view = await waitFor(
      async () => {
        const list = await guestViews(desktop, site.port);
        return list.find((v) => v.user === 'anonymous');
      },
      { what: 'browser pane WebContentsView to load local test site', timeout: 25_000 },
    );

    const coords = await evalInWebContents<{ blank: { x: number; y: number }; link: { x: number; y: number } }>(
      desktop,
      view.id,
      `(() => {
        const b = document.getElementById('blank-area').getBoundingClientRect();
        const l = document.getElementById('ext-link').getBoundingClientRect();
        return {
          blank: { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) },
          link: { x: Math.round(l.left + l.width / 2), y: Math.round(l.top + l.height / 2) },
        };
      })()`,
    );

    // Clear previous popup calls before testing child WebContentsView context menus.
    await desktop.app.evaluate(() => {
      const spy = (globalThis as unknown as { __e2eMenuSpy?: { calls: unknown[] } }).__e2eMenuSpy;
      if (spy) spy.calls.length = 0;
    });

    const rightClickInView = async (x: number, y: number) => {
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

    await rightClickInView(coords.blank.x, coords.blank.y);
    const pagePopup = await waitFor(
      async () => {
        const list = await desktop.app.evaluate(
          () => (globalThis as unknown as { __e2eMenuSpy?: { calls: PopupRec[] } }).__e2eMenuSpy?.calls ?? [],
        );
        return list.length >= 1 ? list[0] : undefined;
      },
      { what: 'browser WebContentsView page context menu popup', timeout: 10_000 },
    );
    expect(pagePopup.windowId).toBe(mainWinId);
    expect(pagePopup.hasFrame).toBe(true);
    expect(pagePopup.frameUrl).toContain(`:${site.port}/`);
    expect(pagePopup.items.map((i) => i.label)).toEqual(expect.arrayContaining(['Back', 'Forward', 'Reload', 'Inspect']));

    await rightClickInView(coords.link.x, coords.link.y);
    const linkPopup = await waitFor(
      async () => {
        const list = await desktop.app.evaluate(
          () => (globalThis as unknown as { __e2eMenuSpy?: { calls: PopupRec[] } }).__e2eMenuSpy?.calls ?? [],
        );
        return list.length >= 2 ? list[1] : undefined;
      },
      { what: 'browser WebContentsView link context menu popup', timeout: 10_000 },
    );
    expect(linkPopup.windowId).toBe(mainWinId);
    expect(linkPopup.hasFrame).toBe(true);
    expect(linkPopup.items.map((i) => i.label)).toEqual(expect.arrayContaining(['Open Link in System Browser', 'Copy Link', 'Inspect']));
  } finally {
    await desktop.app.evaluate(({ Menu }) => {
      const g = globalThis as unknown as { __e2eMenuSpy?: { orig: typeof Menu.prototype.popup } };
      if (g.__e2eMenuSpy) {
        Menu.prototype.popup = g.__e2eMenuSpy.orig;
        delete g.__e2eMenuSpy;
      }
    });
    await site.close();
  }
});

test('clear profile site data (clearPartitionData) wipes cookies and localStorage via UI and while visible', async ({ desktop }) => {
  test.setTimeout(150_000);
  await desktop.localReady();
  const site = await startLocalTestSite();

  try {
    await desktop.api('PUT', '/api/web-apps', {
      version: 1,
      profiles: [{ id: 'alice', name: 'Alice', color: '#3b82f6' }],
      apps: [{ id: 'clearsite', name: 'ClearSite', url: site.baseUrl, profile: 'alice' }],
    });
    await desktop.win.evaluate(() =>
      (window as unknown as { desktopShell?: { profiles?: { sync(): Promise<unknown> } } }).desktopShell?.profiles?.sync(),
    );

    const launchBtn = desktop.win.getByTestId('webapp-launch-clearsite');
    await expect(launchBtn).toBeVisible({ timeout: 15_000 });
    await launchBtn.click();

    const seedState = async (marker: string) => {
      const view = await waitFor(async () => (await guestViews(desktop, site.port)).find((v) => v.partition.includes('profile-alice')), {
        what: 'Alice WebContentsView',
        timeout: 25_000,
      });
      await evalInWebContents(
        desktop,
        view.id,
        `(() => {
          localStorage.setItem('site_marker', ${JSON.stringify(marker)});
          location.href = '/login?user=alice';
        })()`,
      );
      await waitFor(
        async () => {
          const v = (await guestViews(desktop, site.port)).find((x) => x.partition.includes('profile-alice'));
          return v?.user === 'alice' && v.ls === marker ? v : undefined;
        },
        { what: 'cookie and localStorage seeded in Alice profile', timeout: 20_000 },
      );
      // Confirm both survive a normal reload before clearing.
      await desktop.app.evaluate(({ webContents }, id) => webContents.fromId(id)?.reload(), view.id);
      await waitFor(
        async () => {
          const v = (await guestViews(desktop, site.port)).find((x) => x.partition.includes('profile-alice'));
          return v?.user === 'alice' && v.ls === marker ? v : undefined;
        },
        { what: 'cookie and localStorage persisted across reload', timeout: 20_000 },
      );
      return view;
    };

    // Pass 1: Clear Site Data through Settings › Browser › Web Apps & Profiles (view hidden -> unloaded & cleared).
    await seedState('secret-from-pass-1');

    await desktop.win.locator('.sidebar-head button').last().click();
    const settings = desktop.win.locator('[role=tabpanel] .settings-page');
    await settings
      .locator('.settings-nav button')
      .filter({ hasText: /^Browser$/ })
      .click();
    await settings.getByRole('tab', { name: 'Web Apps & Profiles' }).click();
    await settings.getByTestId('webapps-select-profile-alice').click();
    await settings.getByTestId('webapps-profile-detail').getByRole('button', { name: 'Clear Site Data' }).click();
    const confirm = desktop.win.getByRole('dialog');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Clear Site Data' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(desktop.win.locator('[data-toasts]')).toContainText('Alice');

    // Return to ClearSite tab: view rematerializes clean with zero cookie and zero localStorage!
    await launchBtn.click();
    await waitFor(
      async () => {
        const v = (await guestViews(desktop, site.port)).find((x) => x.partition.includes('profile-alice'));
        return v?.user === 'anonymous' && v.ls === 'empty' ? v : undefined;
      },
      { what: 'Alice cookies and localStorage cleared after Settings Clear Site Data', timeout: 25_000 },
    );

    // Pass 2: Seed again and invoke `clearData('alice')` while the view is visible
    // so the visible-reload branch of `BrowserHost.clearPartitionData` is exercised too.
    await seedState('secret-from-pass-2');
    const cleared = await desktop.win.evaluate(() =>
      (window as unknown as { desktopShell: { profiles: { clearData(id: string): Promise<boolean> } } }).desktopShell.profiles.clearData(
        'alice',
      ),
    );
    expect(cleared).toBe(true);
    await waitFor(
      async () => {
        const v = (await guestViews(desktop, site.port)).find((x) => x.partition.includes('profile-alice'));
        return v?.user === 'anonymous' && v.ls === 'empty' ? v : undefined;
      },
      { what: 'visible Alice view auto-reloaded with cleared cookies and localStorage', timeout: 25_000 },
    );
  } finally {
    await site.close();
  }
});

test('switching repeatedly between two workspaces showing the same Web App avoids hide/flicker and setBounds churn', async ({
  desktop,
}) => {
  test.setTimeout(150_000);
  await desktop.localReady();
  const site = await startLocalTestSite();

  try {
    await desktop.api('PUT', '/api/web-apps', {
      version: 1,
      profiles: [
        { id: 'alice', name: 'Alice', color: '#3b82f6' },
        { id: 'bob', name: 'Bob', color: '#10b981' },
      ],
      apps: [{ id: 'sharedapp', name: 'SharedApp', url: site.baseUrl, profile: 'alice' }],
    });
    await desktop.win.evaluate(() =>
      (window as unknown as { desktopShell?: { profiles?: { sync(): Promise<unknown> } } }).desktopShell?.profiles?.sync(),
    );

    const launchBtn = desktop.win.getByTestId('webapp-launch-sharedapp');
    await expect(launchBtn).toBeVisible({ timeout: 15_000 });

    // Workspace 1: open SharedApp (Alice profile).
    await launchBtn.click();
    const aliceView = await waitFor(async () => (await guestViews(desktop, site.port)).find((v) => v.partition.includes('profile-alice')), {
      what: 'SharedApp Alice view in workspace 1',
      timeout: 25_000,
    });

    // Create Workspace 2 on local machine and open the same SharedApp (Bob profile).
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
    // Wait for `newWorkspace`'s automatic initial terminal tab to settle before opening SharedApp
    // so it neither steals focus from SharedApp nor races teardown.
    await expect(desktop.win.locator('[role="tablist"] [role="tab"]')).toHaveCount(1, { timeout: 15_000 });

    await launchBtn.click({ button: 'right' });
    await desktop.win.getByRole('menuitem', { name: 'Open with profile…' }).hover();
    await desktop.win.getByRole('menuitem', { name: 'Bob' }).click();

    const bobView = await waitFor(async () => (await guestViews(desktop, site.port)).find((v) => v.partition.includes('profile-bob')), {
      what: 'SharedApp Bob view in workspace 2',
      timeout: 25_000,
    });

    // Switch back to Workspace 1 once so both views have settled initial bounds.
    const ws1 = localMachine.locator(`.ws-item[data-ws-id="${aliceWs}"]`);
    const ws2 = localMachine.locator('.ws-item[data-ws-id]').filter({ hasText: 'ws-two' });
    await ws1.click();
    await expect(ws1).toHaveClass(/selected/);
    await waitFor(
      async () =>
        desktop.app.evaluate(
          ({ BrowserWindow }, [aId, bId]) => {
            const win = BrowserWindow.getAllWindows()[0];
            const children = (win?.contentView?.children ?? []) as Array<{
              webContents?: { id: number };
              getVisible?: () => boolean;
            }>;
            const a = children.find((c) => c.webContents?.id === aId);
            const b = children.find((c) => c.webContents?.id === bId);
            return Boolean(a?.getVisible?.() && !b?.getVisible?.());
          },
          [aliceView.id, bobView.id] as const,
        ),
      { what: 'workspace 1 view visible and workspace 2 view hidden before instrumentation', timeout: 20_000 },
    );

    // Instrument `setVisible` and `setBounds` on both live WebContentsViews in main process
    // to record exact transition ordering and visible-view count across repeated switches.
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
        const visibleMap = new Map<number, boolean>([
          [aId, views.get(aId)!.getVisible()],
          [bId, views.get(bId)!.getVisible()],
        ]);
        const trace: Array<{ wcId: number; op: 'setVisible' | 'setBounds'; value: unknown; visibleAfter: number }> = [];
        const originals = new Map<number, { setVisible: ViewLike['setVisible']; setBounds: ViewLike['setBounds'] }>();
        for (const [id, v] of views) {
          const origVis = v.setVisible.bind(v);
          const origBounds = v.setBounds.bind(v);
          originals.set(id, { setVisible: origVis, setBounds: origBounds });
          v.setVisible = (vis: boolean) => {
            origVis(vis);
            visibleMap.set(id, vis);
            const count = [...visibleMap.values()].filter(Boolean).length;
            trace.push({ wcId: id, op: 'setVisible', value: vis, visibleAfter: count });
          };
          v.setBounds = (rect: RectLike) => {
            origBounds(rect);
            const count = [...visibleMap.values()].filter(Boolean).length;
            trace.push({ wcId: id, op: 'setBounds', value: rect, visibleAfter: count });
          };
        }
        (
          globalThis as unknown as { __e2eFlickerSpy?: { views: typeof views; originals: typeof originals; trace: typeof trace } }
        ).__e2eFlickerSpy = { views, originals, trace };
      },
      [aliceView.id, bobView.id] as const,
    );

    try {
      // Switch repeatedly WS1 -> WS2 -> WS1 -> WS2 -> WS1.
      for (const [target, expectedVisible, expectedHidden] of [
        [ws2, bobView.id, aliceView.id],
        [ws1, aliceView.id, bobView.id],
        [ws2, bobView.id, aliceView.id],
        [ws1, aliceView.id, bobView.id],
      ] as const) {
        await target.click();
        await expect(target).toHaveClass(/selected/);
        await waitFor(
          async () =>
            desktop.app.evaluate(
              ({ BrowserWindow }, [visId, hidId]) => {
                const win = BrowserWindow.getAllWindows()[0];
                const children = (win?.contentView?.children ?? []) as Array<{
                  webContents?: { id: number };
                  getVisible?: () => boolean;
                }>;
                const vis = children.find((c) => c.webContents?.id === visId);
                const hid = children.find((c) => c.webContents?.id === hidId);
                return Boolean(vis?.getVisible?.() && !hid?.getVisible?.());
              },
              [expectedVisible, expectedHidden] as const,
            ),
          { what: `workspace switch settling with view ${expectedVisible} visible`, timeout: 10_000 },
        );
      }

      const trace = await desktop.app.evaluate(
        () =>
          (
            globalThis as unknown as {
              __e2eFlickerSpy?: {
                trace: Array<{ wcId: number; op: 'setVisible' | 'setBounds'; value: unknown; visibleAfter: number }>;
              };
            }
          ).__e2eFlickerSpy?.trace ?? [],
      );

      const visEvents = trace.filter((e) => e.op === 'setVisible');
      const boundsEvents = trace.filter((e) => e.op === 'setBounds');

      // 4 workspace switches -> at least 4 show + 4 hide transitions recorded.
      expect(visEvents.length).toBeGreaterThanOrEqual(8);
      // Anti-flicker invariant: incoming view is ALWAYS shown BEFORE outgoing view hides,
      // so the number of visible native views NEVER drops to 0 mid-switch!
      const zeroGaps = visEvents.filter((e) => e.visibleAfter === 0);
      expect(zeroGaps, `blank-frame gap trace: ${JSON.stringify(visEvents)}`).toEqual([]);
      // Bounds caching invariant: after initial layout, repeated switches at the same geometry
      // do not churn `setBounds` on every toggle.
      expect(boundsEvents.length).toBeLessThanOrEqual(1);

      // Both native WebContentsViews stayed alive with the exact same WebContents IDs (zero recreations).
      const after = await guestViews(desktop, site.port);
      expect(after.map((v) => v.id)).toEqual(expect.arrayContaining([aliceView.id, bobView.id]));
    } finally {
      await desktop.app.evaluate(() => {
        const g = globalThis as unknown as {
          __e2eFlickerSpy?: {
            views: Map<number, { setVisible: unknown; setBounds: unknown }>;
            originals: Map<number, { setVisible: unknown; setBounds: unknown }>;
          };
        };
        if (g.__e2eFlickerSpy) {
          for (const [id, orig] of g.__e2eFlickerSpy.originals) {
            const v = g.__e2eFlickerSpy.views.get(id);
            if (v) {
              v.setVisible = orig.setVisible;
              v.setBounds = orig.setBounds;
            }
          }
          delete g.__e2eFlickerSpy;
        }
      });
    }
  } finally {
    await site.close();
  }
});
