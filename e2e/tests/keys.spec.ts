import { switchHot } from '../harness/settings.ts';
// The keyboard's help (docs/features/04-layout-and-keyboard.md, "Closing
// and undo" and "Keybindings"):
// - Undo (⌘Z, Ctrl+Z on Windows and Linux) brings back what was closed, the
//   newest first, from the app's chrome and never from a terminal, whose
//   program keeps the key; Undo History… (the palette, the Edit menu) lists
//   what was offered, greys what cannot be undone with why, and undoes one
//   from its row.
// - After a chord's first stroke a strip lists the keys that can follow,
//   and goes when the chord runs or is cancelled.
//
// Extended: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/keys.spec.ts'

import { test, expect } from '../harness/fixtures';
import { focusTerminal, mod, newTerminalTab, terminalOfPane } from '../harness/ui';
import type { Locator, Page } from '@playwright/test';
import { waitFor } from '../harness/wait';

const extended = process.env.EXTENDED_TESTS === '1';
const it = extended ? test : test.skip;

// UI-side settings and keybindings of the desktop's built-in local Hub: an
// Electron app instance of its own.
test.use({ appOptions: { isolated: true } });

const tabsOf = (app: Page) => app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');
const closeTabKey = `${mod}+Shift+w`;

/** Moves the keyboard from the panes to the tab bar's first tab: the
 * app's chrome, where Undo is the window's. */
async function toTabBar(app: Page) {
  const tab = tabsOf(app).first();
  await tab.focus();
  await expect(tab).toBeFocused();
}

/** Opens Undo History… from the command palette. */
async function undoHistory(app: Page): Promise<Locator> {
  await app.keyboard.press(`${mod}+Shift+p`);
  await app.keyboard.type('Undo History');
  await app
    .getByRole('option', { name: /Undo History/ })
    .first()
    .click();
  const dialog = app.locator('[data-undo-history]');
  await expect(dialog).toBeVisible();
  return dialog;
}

it('Undo brings back closings one after another from the chrome, never from a terminal; Undo History lists them', async ({
  app,
  remoteClient,
  term,
}) => {
  await remoteClient.setUiSetting('layout.undoClose', 60);
  const tabs = tabsOf(app);
  await newTerminalTab(app);
  await terminalOfPane(term, 1);
  await newTerminalTab(app);
  await terminalOfPane(term, 2);
  await newTerminalTab(app);
  await terminalOfPane(term, 3);
  await expect(tabs).toHaveCount(3);

  // Closed from its terminal; in a terminal the key is the program's.
  await focusTerminal(app);
  await app.keyboard.press(closeTabKey);
  await expect(tabs).toHaveCount(2);
  await focusTerminal(app);
  await app.keyboard.press(`${mod}+z`);
  await app.waitForTimeout(500);
  await expect(tabs).toHaveCount(2);

  // From the tab bar: back.
  await toTabBar(app);
  await app.keyboard.press(`${mod}+z`);
  await expect(tabs).toHaveCount(3);

  // Two closings: the newest comes back first, then the other.
  await focusTerminal(app);
  await app.keyboard.press(closeTabKey);
  await expect(tabs).toHaveCount(2);
  await focusTerminal(app);
  await app.keyboard.press(closeTabKey);
  await expect(tabs).toHaveCount(1);
  await toTabBar(app);
  await app.keyboard.press(`${mod}+z`);
  await expect(tabs).toHaveCount(2);
  await toTabBar(app);
  await app.keyboard.press(`${mod}+z`);
  await expect(tabs).toHaveCount(3);

  // The list: everything offered, what was undone greyed and saying so.
  await focusTerminal(app);
  await app.keyboard.press(closeTabKey);
  await expect(tabs).toHaveCount(2);
  const dialog = await undoHistory(app);
  const entries = dialog.locator('[data-undo-state]');
  await expect(entries).toHaveCount(4);
  await expect(entries.first()).toHaveAttribute('data-undo-state', 'ready');
  await expect(dialog.locator('[data-undo-state="undone"]')).toHaveCount(3);
  await expect(dialog.locator('[data-undo-state="undone"]').first()).toContainText('Undone');
  // Its row's Undo brings it back and closes the list.
  await dialog.locator('[data-undo-entry]').click();
  await expect(dialog).toHaveCount(0);
  await expect(tabs).toHaveCount(3);
});

it('Undo puts tabs moved to another workspace back, and takes away the workspace made for them', async ({ app, remoteClient, term }) => {
  await remoteClient.setUiSetting('layout.undoClose', 60);
  const tabs = tabsOf(app);
  await newTerminalTab(app);
  await terminalOfPane(term, 1);
  await newTerminalTab(app);
  await terminalOfPane(term, 2);
  await tabs.first().click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Move to Workspace' }).click();
  await app.getByRole('menuitem', { name: 'New Workspace…' }).click();
  // Its dialog asks for its folder: the one offered.
  await expect(app.getByRole('dialog', { name: /^New workspace/ }).getByRole('combobox')).toBeFocused();
  await app.keyboard.press('Enter');
  await waitFor(async () => (await term.layout()).workspaces?.length === 2, { what: 'a workspace made for the tab' });
  await expect(app.getByText(/Tab moved to/)).toBeVisible();
  await toTabBar(app);
  await app.keyboard.press(`${mod}+z`);
  await waitFor(
    async () => {
      const l = await term.layout();
      return l.workspaces?.length === 1 && l.workspaces[0].tabs?.length === 2;
    },
    { what: 'the tab back in its workspace, the made one gone' },
  );
});

it('Undo History greys a closing whose time is over, saying so', async ({ app, remoteClient, term }) => {
  await remoteClient.setUiSetting('layout.undoClose', 3);
  const tabs = tabsOf(app);
  await newTerminalTab(app);
  await terminalOfPane(term, 1);
  await newTerminalTab(app);
  await terminalOfPane(term, 2);
  await focusTerminal(app);
  await app.keyboard.press(closeTabKey);
  await expect(tabs).toHaveCount(1);
  await app.waitForTimeout(3500);
  const dialog = await undoHistory(app);
  const entry = dialog.locator('[data-undo-state]').first();
  await expect(entry).toHaveAttribute('data-undo-state', 'expired');
  await expect(entry).toContainText('Can no longer be undone');
  await expect(dialog.locator('[data-undo-entry]')).toHaveCount(0);
  await app.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // Nothing to undo: the key does nothing.
  await toTabBar(app);
  await app.keyboard.press(`${mod}+z`);
  await app.waitForTimeout(300);
  await expect(tabs).toHaveCount(1);
});

test('native menu follows plugin switches and delivers a command to the active page', async ({ desktop }) => {
  await desktop.localReady();
  const page = desktop.win;
  const enabled = (id: string) =>
    desktop.app.evaluate(({ Menu }, command) => Menu.getApplicationMenu()?.getMenuItemById(command)?.enabled, id);
  await newTerminalTab(page);
  const setCode = async (value: boolean) => {
    await switchHot(desktop, 'vscode', value);
    await expect.poll(() => enabled('code.open')).toBe(value);
  };
  await setCode(true);
  await setCode(false);
  const count = await tabsOf(page).count();
  await expect.poll(() => enabled('tab.new')).toBe(true);
  await desktop.app.evaluate(({ BrowserWindow, Menu }, url) => {
    const win = BrowserWindow.getAllWindows().find((window: { webContents: { getURL(): string } }) => window.webContents.getURL() === url);
    if (!win) throw Error('Missing main window');
    Menu.getApplicationMenu()?.getMenuItemById('tab.new')?.click(undefined, win, win.webContents);
  }, page.url());
  await expect(tabsOf(page)).toHaveCount(count + 1);
  await expect.poll(() => enabled('code.open')).toBe(false);
});

it('the Edit menu opens Undo History in the page', async ({ app, remoteClient }) => {
  type Item = { label: string; submenu?: { items: Item[] } };
  const menus: { label: string; items: string[] }[] = await remoteClient.desktop.app.evaluate(({ Menu }) =>
    ((Menu.getApplicationMenu()?.items ?? []) as Item[]).map((m: Item) => ({
      label: m.label,
      items: (m.submenu?.items ?? []).map((i: Item) => i.label),
    })),
  );
  expect(menus.find((m) => m.label === 'Edit')?.items).toContain('Undo History…');
  await remoteClient.desktop.app.evaluate(({ BrowserWindow, Menu }) => {
    const win = BrowserWindow.getAllWindows().find((w: { isVisible(): boolean }) => w.isVisible()) ?? BrowserWindow.getAllWindows()[0];
    Menu.getApplicationMenu()?.getMenuItemById('app.undoHistory')?.click(undefined, win, win.webContents);
  });
  const dialog = app.locator('[data-undo-history]');
  await expect(dialog).toBeVisible();
  await app.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

it('a chord shows the keys that can follow, and they go when it runs or is cancelled', async ({ app, remoteClient, term }) => {
  await remoteClient.setKeybindings([
    { key: 'ctrl+k c', command: 'tab.new' },
    { key: 'ctrl+k ctrl+w', command: 'tab.close' },
  ]);
  const tabs = tabsOf(app);
  await newTerminalTab(app);
  await terminalOfPane(term, 1);
  await focusTerminal(app);
  const strip = app.locator('[data-chord-hints]');

  await app.keyboard.press('Control+k');
  await expect(strip).toBeVisible();
  await expect(strip.locator('li', { hasText: 'New Tab' })).toBeVisible();
  await expect(strip.locator('li', { hasText: 'Close Tab' })).toBeVisible();
  // Shown, the chord waits longer than its 3 s.
  await app.waitForTimeout(3500);
  await expect(strip).toBeVisible();
  await app.keyboard.press('c');
  await expect(strip).toHaveCount(0);
  await expect(tabs).toHaveCount(2);

  // Escape cancels it: nothing runs.
  await terminalOfPane(term, 2);
  await focusTerminal(app);
  await app.keyboard.press('Control+k');
  await expect(strip).toBeVisible();
  await app.keyboard.press('Escape');
  await expect(strip).toHaveCount(0);
  await app.keyboard.press('c');
  await app.waitForTimeout(300);
  await expect(tabs).toHaveCount(2);
});
