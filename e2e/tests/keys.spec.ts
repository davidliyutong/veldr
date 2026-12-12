// The keyboard's help (docs/features/04-layout-and-keyboard.md, "Closing
// and undo" and "Keybindings"):
// - Undo (⌘Z, Ctrl+Z on Windows and Linux) brings back what was closed, the
//   newest first, from the app's chrome and never from a terminal, whose
//   program keeps the key; Undo History… (the palette, the Edit menu) lists
//   what was offered, greys what cannot be undone with why, and undoes one
//   from its row.
// - After a chord's first stroke a strip lists the keys that can follow,
//   and goes when the chord runs or is cancelled.
// - Cmd (Ctrl) held alone shows a letter beside every control in view; a
//   letter typed without it presses that control, and never reaches the
//   terminal; with the pointer on its way, or over a machine's head (its
//   ⌘-hover card), nothing shows; with a menu open only its items get one.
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

/** The letter the key hints give an element (its top left corner). */
async function hintOf(app: Page, el: Locator): Promise<string> {
  const box = (await el.boundingBox())!;
  const label = await app
    .locator('[data-key-hints] .key-hint')
    .evaluateAll(
      (hints, b) =>
        hints
          .find(
            (h) =>
              Math.abs(parseFloat((h as HTMLElement).style.left) - b.x) < 1 && Math.abs(parseFloat((h as HTMLElement).style.top) - b.y) < 1,
          )
          ?.getAttribute('data-hint'),
      box,
    );
  expect(label, 'a hint for the element').toBeTruthy();
  return label!;
}

/** Holds the hints' modifier alone, the pointer still, long enough. */
async function holdForHints(app: Page) {
  await app.keyboard.down(mod);
  await app.waitForTimeout(700);
  await app.keyboard.up(mod);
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

it('the Edit menu holds Undo History… and the View menu Show Key Hints, which run in the page', async ({ app, remoteClient }) => {
  type Item = { label: string; submenu?: { items: Item[] } };
  const menus: { label: string; items: string[] }[] = await remoteClient.desktop.app.evaluate(({ Menu }) =>
    ((Menu.getApplicationMenu()?.items ?? []) as Item[]).map((m: Item) => ({
      label: m.label,
      items: (m.submenu?.items ?? []).map((i: Item) => i.label),
    })),
  );
  expect(menus.find((m) => m.label === 'Edit')?.items).toContain('Undo History…');
  expect(menus.find((m) => m.label === 'View')?.items).toContain('Show Key Hints');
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

it('Cmd/Ctrl held alone labels the controls in view; a letter presses one and never reaches the terminal', async ({ app, term }) => {
  await newTerminalTab(app);
  const first = await terminalOfPane(term, 1);
  await focusTerminal(app);
  // read takes what the terminal gets next; od shows it.
  await app.keyboard.type(`IFS= read -r x; printf '%s' "$x" | od -An -tx1 | sed 's/^ */got-/'`);
  await app.keyboard.press('Enter');

  await holdForHints(app);
  const hints = app.locator('[data-key-hints] .key-hint');
  await expect(hints.first()).toBeVisible();
  expect(await hints.count()).toBeGreaterThan(3);
  await expect(app.locator('[data-key-hints] [role="status"]')).toContainText('Type a letter');

  const header = app.locator('.pane-header.focused');
  const label = await hintOf(app, header.getByRole('button', { name: 'Split Right' }));
  await app.keyboard.type(label);
  await expect(hints).toHaveCount(0);
  await expect(app.locator('.pane-header')).toHaveCount(2);

  // The letter was the hints': the program reads only what is typed now.
  await terminalOfPane(term, 2);
  await app.locator(`.pane .term-host`).first().click();
  await app.keyboard.press('q');
  await app.keyboard.press('Enter');
  await term.waitScreen(first, /^got-71$/m);
});

it('the hints stay away from a hold on its way somewhere, from the ⌘-hover card, and label only an open menu', async ({ app, term }) => {
  await newTerminalTab(app);
  await terminalOfPane(term, 1);
  await focusTerminal(app);
  const hints = app.locator('[data-key-hints] .key-hint');

  // The pointer moving while the key is held: a ⌘-click on its way.
  await app.mouse.move(400, 400);
  await app.keyboard.down(mod);
  for (let i = 1; i <= 5; i++) await app.mouse.move(400 + i * 20, 400, { steps: 2 });
  await app.waitForTimeout(700);
  await app.keyboard.up(mod);
  await expect(hints).toHaveCount(0);

  // Held over a machine's head: its card, no hints.
  const machineHead = app.locator('[data-machine-head]').first();
  await machineHead.hover();
  await app.keyboard.down(mod);
  await app.waitForTimeout(700);
  await expect(hints).toHaveCount(0);
  await app.keyboard.up(mod);

  // A menu open: only its items get a letter, and one presses its item.
  await tabsOf(app).first().click({ button: 'right' });
  const menu = app.getByRole('menu');
  await expect(menu).toBeVisible();
  await holdForHints(app);
  await expect(hints.first()).toBeVisible();
  // Every letter lies on the menu: nothing under it gets one.
  const box = (await menu.boundingBox())!;
  const at = await hints.evaluateAll((els) =>
    els.map((e) => [parseFloat((e as HTMLElement).style.left), parseFloat((e as HTMLElement).style.top)]),
  );
  for (const [x, y] of at) {
    expect(x).toBeGreaterThanOrEqual(box.x - 1);
    expect(x).toBeLessThanOrEqual(box.x + box.width);
    expect(y).toBeGreaterThanOrEqual(box.y - 1);
    expect(y).toBeLessThanOrEqual(box.y + box.height);
  }
  const label = await hintOf(app, menu.getByRole('menuitem', { name: 'Pin Tab' }));
  await app.keyboard.type(label);
  await expect(menu).toHaveCount(0);
  await waitFor(async () => (await term.layout()).workspaces?.[0]?.tabs?.[0]?.pinned === true, { what: 'the tab pinned' });
});
