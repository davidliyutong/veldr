import { tearOff } from '../harness/documents';
import { test, expect, type Page } from '../harness/fixtures';
import type { Desktop } from '../harness/desktop';
import { newTerminalTab, mod } from '../harness/ui';

async function exercise(desktop: Desktop, win: Page) {
  await newTerminalTab(win);
  const original = await win.locator('.tab.active').getAttribute('data-tab-pane');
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
  await expect(win.locator('.tab.active')).toHaveAttribute('data-tab-pane', original!);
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
  await expect(win.locator('.tab.active')).toHaveAttribute('data-tab-pane', original!);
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
