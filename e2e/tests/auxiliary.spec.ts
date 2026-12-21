import { tearOff } from '../harness/documents';
import { test, expect, type Page } from '../harness/fixtures';
import type { Desktop } from '../harness/desktop';
import { newTerminalTab, mod } from '../harness/ui';

async function exercise(desktop: Desktop, win: Page) {
  await newTerminalTab(win);
  const original = await win.locator('.tab.active').getAttribute('data-tab-pane');
  const returnedTab = win.locator(`.tab[data-tab-pane="${original}"]`);
  // A blocked navigation returns ownership without switching away from another main-window tab.
  const selectReturnedTab = async () => {
    await returnedTab.click();
    await expect(returnedTab).toHaveAttribute('aria-selected', 'true');
  };
  const child = await tearOff(desktop, win);
  await expect(child.locator('.term-input')).toBeVisible();
  const used = await child.evaluate(() => window.name);
  expect(used).toBeTruthy();
  const result = await child.evaluate(async () => {
    const globals = window as unknown as {
      desktopChannels?: { open(path: string, protocols: string[]): string };
      desktopShell?: { windows: { openTab(opts: { m: string; pane: string }): Promise<string> } };
    };
    let ports = 0;
    const count = (e: MessageEvent) => {
      ports += e.ports.length;
    };
    window.addEventListener('message', count);
    globals.desktopChannels?.open('/api/v1/term', []);
    const granted = await globals.desktopShell?.windows.openTab({ m: 'local', pane: 'unknown' });
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    window.removeEventListener('message', count);
    return {
      permissions: !!granted,
      ports,
      nested: !!window.open('about:blank', '_blank'),
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    };
  });
  expect(result).toMatchObject({ permissions: false, ports: 0, nested: false });
  expect(result.csp).toContain("script-src 'none'");
  expect(result.csp).toContain("frame-src 'none'");
  await child.keyboard.press(mod + '+Shift+p');
  await expect(child.locator('.palette input')).toBeFocused();
  await expect(child.getByRole('option', { name: /Move Back to Main Window/ })).toBeVisible();
  await expect(win.locator('.palette')).toHaveCount(0);
  await child.keyboard.press('Escape');
  await expect(child.locator('.palette')).toHaveCount(0);
  // Main-process navigation bypasses the cancellable renderer events.
  const native = await desktop.app.browserWindow(child);
  try {
    await native.evaluate((w, url) => {
      void w.webContents.loadURL(url).catch(() => {});
    }, win.url());
    await expect.poll(() => child.isClosed()).toBe(true);
  } finally {
    await native.dispose();
  }
  await selectReturnedTab();
  // Loading another blank document is a navigation too, even if
  // Electron reported the initial load before registration.
  const reopened = await tearOff(desktop, win);
  const blank = await desktop.app.browserWindow(reopened);
  try {
    await blank.evaluate((w) => {
      void w.webContents.loadURL('about:blank').catch(() => {});
    });
    await expect.poll(() => reopened.isClosed()).toBe(true);
  } finally {
    await blank.dispose();
  }
  await selectReturnedTab();
  const embedded = await tearOff(desktop, win);
  await embedded.evaluate(() => {
    // The CSP cannot block every blank frame. The shell must retire
    // the child before a new document can take over.
    requestAnimationFrame(() => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<p>unexpected document</p>';
      document.body.append(frame);
    });
  });
  await expect.poll(() => embedded.isClosed()).toBe(true);
  await selectReturnedTab();

  // A normal program window in this same partition still receives a
  // MessagePort, with no access to the main window's shell bridge.
  const [program] = await Promise.all([
    desktop.app.waitForEvent('window'),
    win.evaluate(() => {
      window.open('/m/local/gui/123', '_blank');
    }),
  ]);
  try {
    await program.waitForURL('**/m/local/gui/123', { waitUntil: 'domcontentloaded' });
    const capabilities = await program.evaluate(
      () =>
        new Promise((resolve) => {
          const { desktopChannels } = window as unknown as { desktopChannels: { open(path: string, protocols: string[]): string } };
          const id = desktopChannels.open('/api/v1/term', []);
          window.addEventListener('message', function accept(e) {
            if (e.data?.desktopChannelPort !== id) return;
            window.removeEventListener('message', accept);
            resolve({ ports: e.ports.length, shell: 'desktopShell' in window });
            e.ports[0]?.close();
          });
        }),
    );
    expect(capabilities).toEqual({ ports: 1, shell: false });
  } finally {
    if (!program.isClosed()) await program.close();
  }

  const denied = (name: string) => win.evaluate((token) => !window.open('about:blank', token), name);
  expect(await denied(used)).toBe(true);
  const unused = await win.evaluate((pane) => {
    const shell = (window as unknown as { desktopShell: { windows: { openTab(opts: { m: string; pane: string }): Promise<string> } } })
      .desktopShell;
    return shell.windows.openTab({ m: 'local', pane });
  }, original!);
  expect(unused).toBeTruthy();
  await win.reload({ waitUntil: 'domcontentloaded' });
  expect(await denied(unused)).toBe(true);
  await expect(win.locator('.tab.active')).toHaveAttribute('data-tab-pane', original!);
}
test('an auxiliary window cannot acquire local hub or bridge access and cannot navigate', async ({ desktop }) => {
  await desktop.localReady();
  await exercise(desktop, desktop.win);
});
test('the same auxiliary restrictions apply in a paired hub partition', async ({ remoteClient }) => {
  await exercise(remoteClient.desktop, remoteClient.win);
});
