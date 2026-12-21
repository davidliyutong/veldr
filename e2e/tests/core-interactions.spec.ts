import { switchHot } from '../harness/settings.ts';
// Core desktop UI interactions (docs/features/52-ui-components.md,
// docs/features/04-layout-and-keyboard.md, docs/features/32-browser-and-ports.md,
// docs/features/43-ai-assistant.md):
//
// - Hold-to-confirm (HoldButton and hold menu items): short press cancels with
//   hint, full hold acts; under reduced motion (:root[data-motion='reduced'] via
//   prefers-reduced-motion media query and the appearance.motion setting), the
//   fill steps and the 3-2-1 countdown animation runs in real Chromium.
// - Tab × closes only its own tab while leaving other selected tabs open and
//   selected; multi-select in tabs/Explorer and DOM selection scopes
//   (selectionScope.ts) stay isolated from chrome and sibling surfaces.
// - Ports panel inline "Forward a Port" row validates, creates a real working
//   port forward, and cleans up cleanly on Stop Forwarding.
// - Row context menus & jumpable links across AI Providers, Remote Devices
//   and Variable Vault Access Log (variable link
//   -> Variables tab, machine filter).
// - Pane header path menu (pathMenu.ts: Reveal in Explorer, Copy Path) and
//   full paths for clipped Explorer names.
// - "Don't ask again" (askAgain.ts): turns off layout.confirmBulkClose, links
//   back to its Settings row from the toast, and skips the next prompt.
// - Cross-machine multi-select workspaces across local + Docker SSH machine:
//   mute/unmute together and single confirmation + single Undo close.
// - AI result card height bounds (.ai-overlay max-height + scrollable body) and
//   macOS titlebar drag-region overlay clickability (real computed
//   -webkit-app-region: no-drag + real Playwright click over the drag strip).

import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { ALIAS } from '../harness/sshd';
import { leafTerminals, TermClient } from '../harness/term';
import { cdInTerminal, clickBarAction, explorer, mod, newTerminalTab, showPanel, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

const tabsOf = (page: Page) => page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');

/** Starts an ephemeral loopback HTTP server returning `body` for every request. */
async function startHttpServer(body: string): Promise<{ port: number; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Moves the mouse onto the center of `loc`, holds the primary button down,
 * runs `whileHolding`, and releases after `until` resolves (or on error). */
async function holdControl(page: Page, loc: Locator, whileHolding: () => Promise<void>, until: () => Promise<void>) {
  const box = await loc.boundingBox();
  expect(box, 'hold control bounding box').not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  try {
    await whileHolding();
    await until();
  } finally {
    await page.mouse.up();
  }
}

/** The SSH machine of the hub, once its state is `status`. */
async function waitRemoteMachine(inst: Instance, status = 'ready', timeout = 60_000) {
  return waitFor(
    async () => {
      const m = (await inst.machines()).find((x) => x.id !== 'local');
      return m?.status === status ? m : null;
    },
    { what: `the SSH machine ${status}`, timeout },
  );
}

test('tab × closes only itself while keeping other selected tabs, and multi-select / DOM selection stay isolated', async ({
  app,
  instance,
  term,
}) => {
  writeFileSync(join(instance.work, 'scoped.md'), '# Scoped Document\n\nFirst scoped paragraph alpha.\n\nSecond scoped paragraph beta.\n');
  writeFileSync(join(instance.work, 'sibling.txt'), 'sibling file\n');

  const tabs = tabsOf(app);
  await newTerminalTab(app);
  const firstAddr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, firstAddr, instance.work);
  await newTerminalTab(app);
  await terminalOfPane(term, 2);
  await newTerminalTab(app);
  await terminalOfPane(term, 3);
  await expect(tabs).toHaveCount(3);

  // Select all 3 tabs (click tab 1, then Shift-click tab 3).
  await tabs.nth(0).click();
  await tabs.nth(2).click({ modifiers: ['Shift'] });
  const tabBarSel = app.locator('.tabbar-selection');
  await expect(tabBarSel.locator('.ui-selection-count')).toHaveText('3 selected');
  await expect(app.locator('.tab.multi')).toHaveCount(3);

  // Click × on the middle tab: ONLY that tab closes; the other 2 remain open and selected.
  await tabs.nth(1).locator('button.tab-close').click();
  await expect(tabs).toHaveCount(2);
  await expect(tabBarSel.locator('.ui-selection-count')).toHaveText('2 selected');
  await expect(app.locator('.tab.multi')).toHaveCount(2);

  // Clicking outside the tab bar clears tab multi-select.
  await app.locator('.pane:has(> .pane-header.focused) .term-host').click();
  await expect(tabBarSel).toHaveCount(0);
  await expect(app.locator('.tab.multi')).toHaveCount(0);

  // Open Explorer, verify list multi-select is isolated from tabs, and open Markdown preview.
  const tree = await explorer(app);
  await expect(tree.getByRole('treeitem', { name: 'scoped.md' })).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: 'sibling.txt' })).toBeVisible();

  // Multi-select two files in Explorer: Explorer selects both rows and reports
  // the count in its status footer, while the tab bar has no selection bar.
  const scopedRow = tree.getByRole('treeitem', { name: 'scoped.md' });
  const siblingRow = tree.getByRole('treeitem', { name: 'sibling.txt' });
  await scopedRow.click({ modifiers: [mod] });
  await siblingRow.click({ modifiers: [mod] });
  const explorerPanel = app.locator('aside.panel[data-panel="files"]');
  await expect(scopedRow).toHaveAttribute('aria-selected', 'true');
  await expect(siblingRow).toHaveAttribute('aria-selected', 'true');
  await expect(explorerPanel.getByRole('status')).toContainText('2 selected');
  await expect(tabBarSel).toHaveCount(0);

  // Plain click opens scoped.md in Markdown preview (clearing Explorer's multi-selection).
  await scopedRow.click();
  await expect(siblingRow).toHaveAttribute('aria-selected', 'false');
  const preview = app.locator('.files-md-preview[data-select-scope]');
  await expect(preview).toBeVisible();
  await expect(preview.locator('h1', { hasText: 'Scoped Document' })).toBeVisible();
  await expect(preview.locator('p').first()).toBeVisible();

  // Cmd/Ctrl+A inside the Markdown preview selects ONLY its scope, never chrome or sidebar text.
  await preview.click();
  await app.keyboard.press(`${mod}+a`);
  const scopedSel = await app.evaluate(() => {
    const sel = window.getSelection();
    const scope = document.querySelector('.files-md-preview[data-select-scope]');
    const anchorIn = !!(scope && sel?.anchorNode && scope.contains(sel.anchorNode));
    const focusIn = !!(scope && sel?.focusNode && scope.contains(sel.focusNode));
    return { text: sel?.toString() ?? '', anchorIn, focusIn };
  });
  expect(scopedSel.anchorIn).toBe(true);
  expect(scopedSel.focusIn).toBe(true);
  expect(scopedSel.text).toContain('Scoped Document');
  expect(scopedSel.text).toContain('Second scoped paragraph beta.');
  expect(scopedSel.text).not.toContain('Explorer');
  expect(scopedSel.text).not.toContain('Machines');

  // Pointer drag starting in the preview and moving across the sidebar activates select-scoped
  // and keeps the selection strictly inside the preview scope. Clear the prior Ctrl/Cmd+A
  // selection first so Chromium starts a selection drag rather than a native text drag-and-drop.
  await app.evaluate(() => window.getSelection()?.removeAllRanges());
  const pBox = (await preview.locator('p').first().boundingBox())!;
  const sidebarBox = (await app.locator('aside.sidebar').boundingBox())!;
  await app.mouse.move(pBox.x + 4, pBox.y + pBox.height / 2);
  await app.mouse.down();
  await app.mouse.move(sidebarBox.x + 20, sidebarBox.y + 40, { steps: 4 });
  const duringDrag = await app.evaluate(() => ({
    rootScoped: document.documentElement.classList.contains('select-scoped'),
    activeScope: document.querySelector('.files-md-preview')?.hasAttribute('data-select-active') ?? false,
  }));
  await app.mouse.up();
  expect(duringDrag).toEqual({ rootScoped: true, activeScope: true });
  const afterDrag = await app.evaluate(() => {
    const sel = window.getSelection();
    const scope = document.querySelector('.files-md-preview[data-select-scope]');
    const anchorIn = !!(scope && sel?.anchorNode && scope.contains(sel.anchorNode));
    const focusIn = !!(scope && sel?.focusNode && scope.contains(sel.focusNode));
    return {
      rootScoped: document.documentElement.classList.contains('select-scoped'),
      anchorIn,
      focusIn,
    };
  });
  expect(afterDrag.rootScoped).toBe(false);
  expect(afterDrag.anchorIn).toBe(true);
  expect(afterDrag.focusIn).toBe(true);

  // While the Markdown preview pane is active, clicking the non-editable statusbar and
  // pressing Cmd/Ctrl+A still stays strictly confined to the preview scope (never selects chrome).
  await app.evaluate(() => window.getSelection()?.removeAllRanges());
  await app.locator('.statusbar').click({ position: { x: 2, y: 10 } });
  await app.keyboard.press(`${mod}+a`);
  const previewFromChrome = await app.evaluate(() => {
    const sel = window.getSelection();
    const scope = document.querySelector('.files-md-preview[data-select-scope]');
    return {
      text: sel?.toString() ?? '',
      anchorIn: !!(scope && sel?.anchorNode && scope.contains(sel.anchorNode)),
      focusIn: !!(scope && sel?.focusNode && scope.contains(sel.focusNode)),
    };
  });
  expect(previewFromChrome.anchorIn).toBe(true);
  expect(previewFromChrome.focusIn).toBe(true);
  expect(previewFromChrome.text).not.toContain('Explorer');

  // Switch back to a terminal tab (no DOM selection scope), click non-editable app chrome,
  // and press Cmd/Ctrl+A: the selection firewall cancels it so nothing in the document is selected.
  await tabs.nth(0).click();
  await app.evaluate(() => window.getSelection()?.removeAllRanges());
  await app.locator('.statusbar').click({ position: { x: 2, y: 10 } });
  await app.keyboard.press(`${mod}+a`);
  const chromeSel = await app.evaluate(() => window.getSelection()?.toString().trim() ?? '');
  expect(chromeSel).toBe('');
});

test('Ports panel new row: Forward a Port validates, forwards live HTTP traffic, and cleans up on Stop', async ({ app }) => {
  const srv = await startHttpServer('ports-panel-e2e-ok');
  const panel = app.locator('.panel[data-panel="browser.forwards"]');
  const row = panel.locator(`[data-testid="port-row-local-${srv.port}"][data-group="forwarded"]`);
  try {
    // Open Browser tab -> Ports popover -> Port Forwards panel.
    await app.locator('[data-new-tab-kinds]').first().click();
    await app.getByRole('menuitem', { name: 'Browser' }).click();
    await app.locator('.pane-header').getByRole('button', { name: 'Ports', exact: true }).click();
    await app.getByTestId('browser-manage-forwards').click();
    await expect(app.getByTestId('forwards-panel')).toBeVisible();

    // Open inline "Forward a Port" form from the panel header.
    await panel.locator('[data-panel-header]').getByRole('button', { name: 'Forward a Port' }).click();
    const newForm = panel.getByTestId('ports-new');
    await expect(newForm).toBeVisible();
    await expect(newForm.getByTestId('ports-new-machine')).toBeVisible();

    const portInput = newForm.locator('input[name="port"]');
    const labelInput = newForm.locator('input[name="label"]');
    await expect(portInput).toBeFocused();

    // Invalid port is caught inline without closing the form.
    await portInput.fill('99999');
    await portInput.press('Enter');
    await expect(portInput).toHaveAttribute('aria-invalid', 'true');
    await expect(newForm).toBeVisible();

    // Valid remote port + optional label creates the forward row.
    await portInput.fill(String(srv.port));
    await labelInput.fill('E2E Demo API');
    await labelInput.press('Enter');

    await expect(newForm).toHaveCount(0);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toHaveAttribute('data-group', 'forwarded');
    await expect(row).toHaveAttribute('data-state', 'running');
    await expect(row).toContainText('E2E Demo API');
    await expect(row).toContainText('Forwarded');

    // Verify the newly forwarded local address actually serves traffic from our server.
    const rowText = (await row.textContent()) ?? '';
    const m = /localhost:(\d+)/.exec(rowText);
    expect(m, `forwarded address in "${rowText}"`).not.toBeNull();
    const localPort = Number(m![1]);
    const forwardUrl = `http://127.0.0.1:${localPort}/`;
    const res = await fetch(forwardUrl, { headers: { Connection: 'close' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ports-panel-e2e-ok');

    // Clean up via Stop Forwarding action on the row.
    const treeRow = row.locator('xpath=ancestor::*[@role="row"][1]');
    await treeRow.hover();
    await treeRow.locator('[data-action="stop"]').click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    // A port still listed under Listening gets no Undo toast. Check the listener directly.
    await expect
      .poll(async () => {
        try {
          await fetch(forwardUrl, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(2000) });
          return 'open';
        } catch (err) {
          return (err as { cause?: NodeJS.ErrnoException }).cause?.code;
        }
      })
      .toBe('ECONNREFUSED');
  } finally {
    if ((await row.count()) > 0) {
      const treeRow = row.locator('xpath=ancestor::*[@role="row"][1]');
      await treeRow.hover().catch(() => {});
      await treeRow
        .locator('[data-action="stop"]')
        .click()
        .catch(() => {});
    }
    await srv.close();
  }
});

test('row context menus and jumpable links across AI Providers, Remote Devices, and Vault Access Log', async ({ app }) => {
  // 1. Settings › AI Providers: row context menu (Turn Off, Turn On, Open).
  await app.locator('.sidebar-head button').last().click();
  const settings = app.locator('[role=tabpanel] .settings-page');
  await expect(settings).toBeVisible();
  await settings
    .locator('.settings-nav button')
    .filter({ hasText: /^AI Providers$/ })
    .click();
  const kimiRow = settings.locator('.provider-row[data-provider="kimi"]');
  await expect(kimiRow).toBeVisible();
  const kimiSwitch = kimiRow.locator('[role=switch]');
  await expect(kimiSwitch).toHaveAttribute('aria-checked', 'true');

  await kimiRow.click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await app.getByRole('menuitem', { name: 'Turn Off', exact: true }).click();
  await expect(kimiSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(kimiRow).toHaveClass(/\boff\b/);

  await kimiRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Turn On', exact: true }).click();
  await expect(kimiSwitch).toHaveAttribute('aria-checked', 'true');

  await kimiRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Open', exact: true }).click();
  await expect(settings.locator('.provider-page-head')).toContainText('Kimi Code');

  // 2. Settings › Remote Access › Devices: row context menu.
  await settings
    .locator('.settings-nav button')
    .filter({ hasText: /^Remote Access$/ })
    .click();
  await settings.getByRole('tab', { name: 'Devices' }).click();
  const deviceRow = settings.locator('[role="row"][data-sel-id]').first();
  await expect(deviceRow).toBeVisible({ timeout: 15_000 });

  await deviceRow.click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Copy Name', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Copy Public Key', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Copy Device ID', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Revoke…', exact: true })).toBeVisible();
  await app.keyboard.press('Escape');

  // 3. Variable Vault › Access log: row context menu & jumpable variable link.
  const vault = await showPanel(app, 'Variable Vault');
  const passphrase = 'core ui test pass';
  await vault.getByRole('textbox', { name: 'New passphrase' }).fill(passphrase);
  await vault.getByRole('textbox', { name: 'Repeat the passphrase' }).fill(passphrase);
  await vault.getByRole('button', { name: 'Create Vault' }).click();
  await expect(vault).toContainText('Unlocked');

  await vault.getByRole('button', { name: 'Add Variable' }).click();
  const addDialog = app.getByRole('dialog', { name: 'New Variable' });
  await addDialog.getByLabel('Name').fill('LINK_VAR');
  await addDialog.getByLabel('Value', { exact: true }).fill('top-secret-42');
  await addDialog.getByRole('button', { name: 'Save' }).click();
  await expect(addDialog).toHaveCount(0);

  // Reveal the variable so the Vault records an Access Log entry.
  const varRow = vault.locator('[role="row"][data-sel-id="LINK_VAR"]');
  await expect(varRow).toBeVisible();
  await varRow.hover();
  await varRow.locator('[data-action="reveal"]').click();
  const revealDialog = app.getByRole('dialog', { name: 'Show the value?' });
  await revealDialog.getByRole('button', { name: 'Show Value' }).click();
  await expect(revealDialog).toHaveCount(0);

  await vault.getByRole('tab', { name: 'Access log' }).click();
  const logEntry = vault.locator('.vault-entry[data-result="revealed"]').first();
  await expect(logEntry).toBeVisible();
  await expect(logEntry).toContainText('LINK_VAR');

  // Row context menu on the access log entry: Copy Names, Copy Entry, Show Only This Machine.
  await logEntry.click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Copy Names', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Copy Entry', exact: true })).toBeVisible();
  await app.getByRole('menuitem', { name: 'Show Only This Machine', exact: true }).click();
  await expect(vault.getByRole('button', { name: 'Machine' })).toContainText('A page');

  // Jumpable variable link in the access log entry switches back to Variables tab and shows LINK_VAR.
  await logEntry.locator('button.link', { hasText: 'LINK_VAR' }).click();
  await expect(vault.getByRole('tab', { name: /^Variables/ })).toHaveAttribute('aria-selected', 'true');
  await expect(vault.locator('[role="row"][data-sel-id="LINK_VAR"]')).toBeVisible();
});

test('pane header path menu reveals folder in Explorer and only clipped names need a path hint', async ({ app, instance, term }) => {
  const demoDir = join(instance.work, 'path-demo');
  mkdirSync(demoDir, { recursive: true });
  const longName = 'wide-name-'.repeat(12) + '.txt';
  writeFileSync(join(demoDir, longName), '');
  writeFileSync(join(demoDir, 'inside.txt'), 'hello path menu\n');

  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, addr, demoDir);

  const paneCwd = app.locator('.pane-header.focused .pane-cwd');
  await expect(paneCwd).toHaveAttribute('data-path', demoDir);

  // Clicking the pane path copies it with a toast.
  await paneCwd.click();
  await expect(app.locator('[data-toasts]')).toContainText('path-demo');

  // Right-clicking the pane path opens the path's own menu (not the pane's menu).
  await paneCwd.click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Copy Path', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Split Right', exact: true })).toHaveCount(0);
  await app.getByRole('menuitem', { name: 'Open Folder in Explorer', exact: true }).click();
  const tree = app.locator('aside.panel[data-panel="files"]').getByRole('tree', { name: 'Explorer' });
  await expect(tree).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: 'path-demo' })).toHaveCount(0);
  await tree.getByRole('treeitem', { name: longName }).locator('.tree-label').hover();
  await expect(app.getByRole('tooltip')).toHaveText(join(demoDir, longName));
  await tree.getByRole('treeitem', { name: 'inside.txt' }).locator('.tree-label').hover();
  await expect(app.getByRole('tooltip')).toHaveCount(0);

  await app.locator('.pane:has(> .pane-header.focused) .term-host').click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'New Workspace Here', exact: true }).click();
  await expect.poll(async () => (await term.layout()).workspaces?.[1]?.cwd).toBe(demoDir);
  const next = await terminalOfPane(term, 2);
  expect(next).not.toBe(addr);
  await expect(paneCwd).toHaveAttribute('data-path', demoDir);
});

test('cross-machine multi-select workspaces mute together and close with one confirmation and one Undo', async ({
  app,
  instance,
  sshd,
  term,
}) => {
  test.setTimeout(150_000);
  // Add Docker SSH machine and wait for it to be ready.
  await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
  const remote = await waitRemoteMachine(instance);

  // Ensure local has 2 workspaces (each with a terminal) so starting a multi-selection
  // on local and extending across the SSH machine covers cross-machine workspace selection.
  await newTerminalTab(app);
  await terminalOfPane(term, 1);

  await app.locator('.sidebar-head [data-head-action="workspace.new"]').click();
  const newWsDialog = app.getByRole('dialog', { name: /^New workspace/ });
  await expect(newWsDialog).toBeVisible();
  await newWsDialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(newWsDialog).toHaveCount(0);
  await terminalOfPane(term, 2);

  // Show the SSH machine and start a terminal tab in its workspace too.
  const remoteBox = app.locator('.machine').filter({ has: app.locator('.machine-label', { hasText: ALIAS }) });
  await remoteBox.getByRole('treeitem', { name: 'Show its terminals' }).click();
  await expect(remoteBox.locator('.ws-item.selected')).toBeVisible({ timeout: 30_000 });
  const remoteTerm = new TermClient(instance, remote.id);
  try {
    await newTerminalTab(app);
    await terminalOfPane(remoteTerm, 1);

    const localRows = app.locator('.ws-item[data-m="local"]');
    const remoteWs = app.locator(`.ws-item[data-m="${remote.id}"]`).first();
    await expect(localRows).toHaveCount(2);
    await expect(remoteWs).toBeVisible();

    // Activate local's first workspace, then mod-click local's second workspace and the
    // SSH machine's workspace -> all 3 workspaces across BOTH machines are selected.
    await localRows.nth(0).click();
    await expect(localRows.nth(0)).toHaveClass(/\bselected\b/);
    await localRows.nth(1).click({ modifiers: [mod] });
    await expect(localRows.nth(0)).toHaveClass(/\bmulti\b/);
    await expect(localRows.nth(1)).toHaveClass(/\bmulti\b/);
    await remoteWs.click({ modifiers: [mod] });
    await expect(remoteWs).toHaveClass(/\bmulti\b/);

    const sidebarSel = app.locator('.sidebar-selection');
    await expect(sidebarSel).toBeVisible();
    await expect(sidebarSel.locator('.ui-selection-count')).toHaveText('3 selected');

    // Mute acts on all selected workspaces across BOTH machines together.
    await clickBarAction(app, sidebarSel, 'Mute 3 Workspaces');
    await expect(localRows.nth(0).locator('.ws-muted')).toBeVisible();
    await expect(localRows.nth(1).locator('.ws-muted')).toBeVisible();
    await expect(remoteWs.locator('.ws-muted')).toBeVisible();
    await waitFor(
      async () => {
        const ll = await term.layout();
        const rl = await remoteTerm.layout();
        return ll.workspaces?.every((w) => w.muted === true) && rl.workspaces?.[0]?.muted === true;
      },
      { what: 'both machines workspaces muted' },
    );

    // Unmute restores all 3 workspaces across both machines.
    await clickBarAction(app, sidebarSel, 'Unmute 3 Workspaces');
    await expect(localRows.nth(0).locator('.ws-muted')).toHaveCount(0);
    await expect(localRows.nth(1).locator('.ws-muted')).toHaveCount(0);
    await expect(remoteWs.locator('.ws-muted')).toHaveCount(0);

    // Close 3 Workspaces asks ONCE for both machines and closes all 3 with ONE Undo toast.
    await clickBarAction(app, sidebarSel, 'Close 3 Workspaces');
    const dialog = app.getByRole('dialog', { name: 'Close 3 workspaces?' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('3 terminals');
    await dialog.getByRole('button', { name: 'Close 3 Workspaces', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await waitFor(
      async () => ((await term.layout()).workspaces?.length ?? 0) === 0 && ((await remoteTerm.layout()).workspaces?.length ?? 0) === 0,
      { what: 'both machines workspaces closed' },
    );

    // Single Undo toast restores ALL 3 workspaces across BOTH machines.
    const undoBtn = app.locator('.ui-toast', { hasText: '3 workspaces closed.' }).getByRole('button', { name: 'Undo' });
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await waitFor(
      async () => ((await term.layout()).workspaces?.length ?? 0) === 2 && ((await remoteTerm.layout()).workspaces?.length ?? 0) === 1,
      { what: 'both machines workspaces restored by single Undo' },
    );
    await expect(app.locator('.ws-item[data-m="local"]')).toHaveCount(2);
    await expect(app.locator(`.ws-item[data-m="${remote.id}"]`)).toHaveCount(1);
  } finally {
    remoteTerm.close();
  }
});

test('AI result card stays height-bounded and scrollable, and overlays stay clickable over the macOS drag strip', async ({
  app,
  instance,
  term,
}) => {
  const longExplanation = Array.from(
    { length: 60 },
    (_, i) =>
      `### Section ${i + 1}\n\nParagraph ${i + 1} explains how the bounded overlay keeps long generated explanations inside its max-height container while preserving smooth vertical scrolling.`,
  ).join('\n\n');

  const aiServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'fake-long-model',
          choices: [{ message: { role: 'assistant', content: longExplanation } }],
          usage: {},
        }),
      );
    });
  });
  await new Promise<void>((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
  try {
    const aiPort = (aiServer.address() as AddressInfo).port;
    await switchHot(instance, 'ai', true);
    const provider = await instance.api<{ id: string }>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Fake Long',
      baseUrl: `http://127.0.0.1:${aiPort}/v1`,
      apiKey: 'sk-e2e-fake-0123456789',
    });
    await instance.api('PUT', '/api/backend/settings', { key: 'purpose.ai.explain', value: `${provider.id}/fake-long-model` });

    // Create a tall markdown file so we can select a paragraph in the lower half of the viewport,
    // causing placeFloat() to open the tall .ai-result card ABOVE it, directly overlapping .tabbar.
    const docBody = Array.from(
      { length: 32 },
      (_, i) => `Paragraph number ${i + 1}: anchor candidate line for AI explanation card placement.`,
    ).join('\n\n');
    writeFileSync(join(instance.work, 'tall.md'), `# Tall Document\n\n${docBody}\n`);

    await newTerminalTab(app);
    await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
    const tree = await explorer(app);
    await tree.getByRole('treeitem', { name: 'tall.md' }).click();
    const preview = app.locator('.files-md-preview');
    await expect(preview).toBeVisible();
    await expect(preview.locator('p').nth(10)).toBeVisible();

    // Pick a visible paragraph near ~57% of viewport height so `above > below` and `top` lands at 8px.
    const anchorInfo = await preview.evaluate((el) => {
      const targetY = window.innerHeight * 0.57;
      const ps = [...el.querySelectorAll('p')];
      let best = ps[0]!;
      let bestDist = Infinity;
      for (const p of ps) {
        const r = p.getBoundingClientRect();
        if (r.height === 0 || r.bottom > window.innerHeight - 20) continue;
        const d = Math.abs(r.top - targetY);
        if (d < bestDist) {
          bestDist = d;
          best = p;
        }
      }
      const range = document.createRange();
      range.selectNodeContents(best);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const r = best.getBoundingClientRect();
      return { x: r.left + 20, y: r.top + r.height / 2 };
    });

    await app.mouse.click(anchorInfo.x, anchorInfo.y, { button: 'right' });
    await app.getByRole('menuitem', { name: 'AI: Explain Selection', exact: true }).click();

    const card = app.locator('.ai-result');
    await expect(card).toContainText('Section 1');
    await expect(card).toContainText('Section 60');

    // Assert height bounds and scrollability in real Chromium layout.
    const metrics = await app.evaluate(() => {
      const cardEl = document.querySelector<HTMLElement>('.ai-result')!;
      const overlayEl = cardEl.querySelector<HTMLElement>('.ai-overlay')!;
      const bodyEl = cardEl.querySelector<HTMLElement>('.ai-overlay-body')!;
      const cardRect = cardEl.getBoundingClientRect();
      const overlayRect = overlayEl.getBoundingClientRect();
      const beforeScroll = bodyEl.scrollTop;
      bodyEl.scrollTop = 240;
      const afterScroll = bodyEl.scrollTop;
      return {
        vh: window.innerHeight,
        cardTop: cardRect.top,
        cardBottom: cardRect.bottom,
        overlayHeight: overlayRect.height,
        bodyClientHeight: bodyEl.clientHeight,
        bodyScrollHeight: bodyEl.scrollHeight,
        beforeScroll,
        afterScroll,
      };
    });
    const maxBound = Math.min(metrics.vh * 0.65, 520);
    expect(metrics.overlayHeight).toBeLessThanOrEqual(maxBound + 2);
    expect(metrics.cardTop).toBeGreaterThanOrEqual(0);
    expect(metrics.cardBottom).toBeLessThanOrEqual(metrics.vh + 1);
    expect(metrics.bodyScrollHeight).toBeGreaterThan(metrics.bodyClientHeight + 100);
    expect(metrics.afterScroll).toBeGreaterThan(metrics.beforeScroll + 100);

    // On macOS, verify the integrated titlebar drag strip, that [data-float] (.ai-result) has
    // computed -webkit-app-region: no-drag, and that an overlay drawn directly over the top
    // drag strip receives a real Playwright click inside y < tabbar.bottom.
    const closeBtn = card.locator('[data-ai-result-action="close"]');
    if (process.platform === 'darwin') {
      const floatDrag = await app.evaluate(() => {
        const readAppRegion = (el: Element) => {
          const cs = getComputedStyle(el) as CSSStyleDeclaration & { appRegion?: string; webkitAppRegion?: string };
          return cs.getPropertyValue('-webkit-app-region') || cs.appRegion || cs.webkitAppRegion || '';
        };
        const tabbar = document.querySelector<HTMLElement>('.tabbar')!;
        const cardEl = document.querySelector<HTMLElement>('.ai-result')!;
        const closeEl = cardEl.querySelector<HTMLElement>('[data-ai-result-action="close"]')!;
        return {
          titlebar: document.documentElement.dataset.titlebar,
          tabbarRegion: readAppRegion(tabbar),
          cardRegion: readAppRegion(cardEl),
          closeRegion: readAppRegion(closeEl),
        };
      });
      expect(floatDrag.titlebar).toBe('mac');
      expect(floatDrag.tabbarRegion).toBe('drag');
      expect(floatDrag.cardRegion).toBe('no-drag');
      expect(floatDrag.closeRegion).toBe('no-drag');
    }

    await closeBtn.click();
    await expect(card).toHaveCount(0);

    // Open a short context-menu overlay directly over the macOS titlebar drag strip
    // (.sidebar-head has -webkit-app-region: drag across y: 0..44px) and verify both its
    // computed no-drag region and a real Playwright click at coordinates inside y < header.bottom.
    if (process.platform === 'darwin') {
      const sidebarHead = app.locator('.sidebar-head');
      await sidebarHead.click({ button: 'right', position: { x: 96, y: 6 } });
      const newWsItem = app.getByRole('menuitem', { name: /^New Workspace…/ });
      await expect(newWsItem).toBeVisible();
      const overlayHit = await app.evaluate(() => {
        const readAppRegion = (el: Element) => {
          const cs = getComputedStyle(el) as CSSStyleDeclaration & { appRegion?: string; webkitAppRegion?: string };
          return cs.getPropertyValue('-webkit-app-region') || cs.appRegion || cs.webkitAppRegion || '';
        };
        const head = document.querySelector<HTMLElement>('.sidebar-head')!;
        const menu = document.querySelector<HTMLElement>('.context-menu')!;
        const item = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('New Workspace'))!;
        const headRect = head.getBoundingClientRect();
        const itemRect = item.getBoundingClientRect();
        return {
          headRegion: readAppRegion(head),
          menuRegion: readAppRegion(menu),
          itemRegion: readAppRegion(item),
          headBottom: headRect.bottom,
          itemCenterY: itemRect.top + itemRect.height / 2,
        };
      });
      expect(overlayHit.headRegion).toBe('drag');
      expect(overlayHit.menuRegion).toBe('no-drag');
      expect(overlayHit.itemRegion).toBe('no-drag');
      expect(overlayHit.itemCenterY).toBeLessThan(overlayHit.headBottom);

      // Real Playwright click inside the macOS drag strip activates New Workspace… (never hijacked as window drag).
      await newWsItem.click();
      const wsDialog = app.getByRole('dialog', { name: /^New workspace/ });
      await expect(wsDialog).toBeVisible();
      await app.keyboard.press('Escape');
      await expect(wsDialog).toHaveCount(0);
    }
  } finally {
    await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  }
});

test.describe('UI settings: hold-to-confirm reduced-motion countdown and Don’t ask again', () => {
  // Mutates appearance.motion and layout.confirmBulkClose on the desktop's built-in Hub.
  test.use({ appOptions: { isolated: true } });

  test('HoldButton and hold menu item: normal hold fill and reduced-motion countdown via emulateMedia and setting', async ({
    app,
    remoteClient,
    term,
  }) => {
    const tabs = tabsOf(app);
    await newTerminalTab(app);
    await terminalOfPane(term, 1);
    await newTerminalTab(app);
    await terminalOfPane(term, 2);
    await newTerminalTab(app);
    await terminalOfPane(term, 3);
    await expect(tabs).toHaveCount(3);

    // Select 2 tabs -> TabSelection shows HoldButton [data-close-tabs].
    const selectTwoTabs = async () => {
      await tabs.nth(0).click();
      await tabs.nth(1).click({ modifiers: [mod] });
      await expect(app.locator('[data-close-tabs]')).toBeVisible();
    };

    await selectTwoTabs();
    const holdBtn = app.locator('[data-close-tabs]');

    // 1. Normal motion: verify root has no data-motion="reduced".
    await app.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(() => app.evaluate(() => document.documentElement.dataset.motion ?? '')).toBe('');

    // Short press releases early -> does NOT close tabs and displays the hold hint.
    const shortBox = (await holdBtn.boundingBox())!;
    await app.mouse.move(shortBox.x + shortBox.width / 2, shortBox.y + shortBox.height / 2);
    await app.mouse.down();
    await app.waitForTimeout(120);
    await app.mouse.up();
    await expect(tabs).toHaveCount(3);
    await expect(holdBtn.locator('.ui-hold-hint[role="status"]')).toContainText(/^Ends 2 terminals/);

    // Full hold in normal motion: linear ::before fill, no ::after countdown badge, confirms after HOLD_MS.
    let normalStyle: { holding: boolean; beforeName: string; beforeTiming: string; afterContent: string } | undefined;
    await holdControl(
      app,
      holdBtn,
      async () => {
        await expect(holdBtn).toHaveAttribute('data-holding', 'true');
        normalStyle = await holdBtn.evaluate((el) => {
          const before = getComputedStyle(el, '::before');
          const after = getComputedStyle(el, '::after');
          return {
            holding: el.hasAttribute('data-holding'),
            beforeName: before.animationName,
            beforeTiming: before.animationTimingFunction,
            afterContent: after.content,
          };
        });
      },
      async () => {
        await expect(tabs).toHaveCount(1, { timeout: 5_000 });
      },
    );
    expect(normalStyle?.holding).toBe(true);
    expect(normalStyle?.beforeName).toBe('ui-hold-fill');
    expect(normalStyle?.beforeTiming).toMatch(/linear|cubic-bezier\(0,\s*0,\s*1,\s*1\)/);
    expect(normalStyle?.afterContent).toBe('none');

    // Undo restores all 3 tabs.
    await app.locator('.ui-toast').getByRole('button', { name: 'Undo' }).click();
    await expect(tabs).toHaveCount(3);

    // 2. Reduced motion via prefers-reduced-motion media query (appearance.motion === 'system').
    await app.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => app.evaluate(() => document.documentElement.dataset.motion ?? '')).toBe('reduced');

    await selectTwoTabs();
    let reducedStyle:
      | {
          beforeTiming: string;
          afterContent: string;
          afterAnimName: string;
          afterTiming: string;
          hasCountAnim: boolean;
        }
      | undefined;
    await holdControl(
      app,
      holdBtn,
      async () => {
        await expect(holdBtn).toHaveAttribute('data-holding', 'true');
        reducedStyle = await holdBtn.evaluate((el) => {
          const before = getComputedStyle(el, '::before');
          const after = getComputedStyle(el, '::after');
          const anims = el.getAnimations({ subtree: true }).map((a) => (a as CSSAnimation).animationName);
          return {
            beforeTiming: before.animationTimingFunction,
            afterContent: after.content,
            afterAnimName: after.animationName,
            afterTiming: after.animationTimingFunction,
            hasCountAnim: anims.includes('ui-hold-count'),
          };
        });
      },
      async () => {
        await expect(tabs).toHaveCount(1, { timeout: 5_000 });
      },
    );
    expect(reducedStyle?.beforeTiming).toMatch(/steps\(3/);
    expect(reducedStyle?.afterContent).toContain('counter(hold-left');
    expect(reducedStyle?.afterAnimName).toBe('ui-hold-count');
    expect(reducedStyle?.afterTiming).toMatch(/steps\(3/);
    expect(reducedStyle?.hasCountAnim).toBe(true);

    // Undo restores all 3 tabs, then also verify a held context-menu item under reduced motion.
    await app.locator('.ui-toast').getByRole('button', { name: 'Undo' }).click();
    await expect(tabs).toHaveCount(3);

    await selectTwoTabs();
    await tabs.nth(1).click({ button: 'right' });
    const closeMenuItem = app.getByRole('menuitem', { name: /Close 2 Tabs/ });
    await expect(closeMenuItem).toHaveClass(/\bhold\b/);
    let menuReducedStyle: { beforeTiming: string; afterContent: string; afterAnimName: string } | undefined;
    await holdControl(
      app,
      closeMenuItem,
      async () => {
        await expect(closeMenuItem).toHaveAttribute('data-holding', 'true');
        menuReducedStyle = await closeMenuItem.evaluate((el) => {
          const before = getComputedStyle(el, '::before');
          const after = getComputedStyle(el, '::after');
          return {
            beforeTiming: before.animationTimingFunction,
            afterContent: after.content,
            afterAnimName: after.animationName,
          };
        });
      },
      async () => {
        await expect(tabs).toHaveCount(1, { timeout: 5_000 });
      },
    );
    expect(menuReducedStyle?.beforeTiming).toMatch(/steps\(3/);
    expect(menuReducedStyle?.afterContent).toContain('counter(hold-left');
    expect(menuReducedStyle?.afterAnimName).toBe('ui-hold-count');

    // 3. Explicit appearance.motion = 'reduced' setting sets data-motion='reduced' even when media is no-preference.
    await app.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(() => app.evaluate(() => document.documentElement.dataset.motion ?? '')).toBe('');
    await remoteClient.setUiSetting('appearance.motion', 'reduced');
    await expect.poll(() => app.evaluate(() => document.documentElement.dataset.motion ?? '')).toBe('reduced');
  });

  test("Don't ask again turns off layout.confirmBulkClose, links to its Settings row, and skips the next prompt", async ({
    app,
    remoteClient,
    term,
  }) => {
    // Create 2 workspaces on local, each holding a terminal.
    await newTerminalTab(app);
    await terminalOfPane(term, 1);

    await app.locator('.sidebar-head [data-head-action="workspace.new"]').click();
    const newWsDialog = app.getByRole('dialog', { name: /^New workspace/ });
    await expect(newWsDialog).toBeVisible();
    await newWsDialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(newWsDialog).toHaveCount(0);
    await terminalOfPane(term, 2);

    const wsRows = app.locator('.ws-item[data-m="local"]');
    await expect(wsRows).toHaveCount(2);

    // Workspace 2 is active: a single mod-click on workspace 1 selects BOTH workspaces.
    await wsRows.nth(0).click({ modifiers: [mod] });
    const sidebarSel = app.locator('.sidebar-selection');
    await expect(sidebarSel.locator('.ui-selection-count')).toHaveText('2 selected');
    await clickBarAction(app, sidebarSel, 'Close 2 Workspaces');

    const confirm = app.getByRole('dialog', { name: 'Close 2 workspaces?' });
    await expect(confirm).toBeVisible();
    const dontAsk = confirm.getByRole('checkbox', { name: "Don't ask again" });
    await expect(dontAsk).toBeVisible();
    await expect(dontAsk).not.toBeChecked();
    await dontAsk.check();
    await confirm.getByRole('button', { name: 'Close 2 Workspaces', exact: true }).click();
    await expect(confirm).toHaveCount(0);

    // The setting is turned off and the toast offers "Open Settings" straight to that row.
    const turnedOffToast = app.locator('.ui-toast', { hasText: 'Confirm closing several terminals' });
    await expect(turnedOffToast).toBeVisible();
    await turnedOffToast.getByRole('button', { name: 'Open Settings', exact: true }).click();

    const settingRow = app.locator('[role=tabpanel] .settings-page [data-key="layout.confirmBulkClose"]');
    await expect(settingRow).toBeVisible();
    await expect(settingRow.locator('[role=switch]')).toHaveAttribute('aria-checked', 'false');

    await expect
      .poll(
        async () =>
          (await remoteClient.desktop.api<{ values: Record<string, { value: unknown }> }>('GET', '/api/ui/settings')).values[
            'layout.confirmBulkClose'
          ]?.value,
      )
      .toBe(false);

    // Restore both closed workspaces via Undo toast, then select both and close again: skips confirmation.
    const undoCloseToast = app.locator('.ui-toast', { hasText: '2 workspaces closed.' });
    await expect(undoCloseToast).toBeVisible();
    await undoCloseToast.getByRole('button', { name: 'Undo' }).click();
    await expect(wsRows).toHaveCount(2);

    await wsRows.nth(0).click();
    await wsRows.nth(1).click({ modifiers: [mod] });
    await expect(sidebarSel.locator('.ui-selection-count')).toHaveText('2 selected');
    await clickBarAction(app, sidebarSel, 'Close 2 Workspaces');

    // No dialog appears; both workspaces close immediately.
    await expect(app.getByRole('dialog')).toHaveCount(0);
    await expect(wsRows).toHaveCount(0);
  });
});

test('another desktop adding a tab invalidates an outstanding workspace close', async ({ app, instance, term, desktop }) => {
  test.setTimeout(150_000);
  await newTerminalTab(app);
  const first = await terminalOfPane(term, 1);
  await app.locator('.sidebar-head [data-head-action="workspace.new"]').click();
  const create = app.getByRole('dialog', { name: /^New workspace/ });
  await create.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(create).toHaveCount(0);
  const second = await terminalOfPane(term, 2);

  const { win: other } = await desktop.connectRemote(instance);
  const rows = '.ws-item[data-m="local"]';
  await expect(other.locator(rows).first()).toHaveAttribute('aria-current', 'true');
  await other.locator(rows).nth(1).click();
  await expect(tabsOf(other)).toHaveCount(1);
  await app.locator(rows).nth(1).click();
  await app
    .locator(rows)
    .first()
    .click({ modifiers: [mod] });
  const selection = app.locator('.sidebar-selection');
  await expect(selection.locator('.ui-selection-count')).toHaveText('2 selected');
  await clickBarAction(app, selection, 'Close 2 Workspaces');
  const question = app.getByRole('dialog', { name: 'Close 2 workspaces?' });
  await expect(question).toContainText('2 terminals');

  // Wait for the actual update behind the modal before answering the older question.
  await newTerminalTab(other);
  const added = await terminalOfPane(term, 3);
  await expect(app.locator('.tab[role="tab"]')).toHaveCount(2);
  await question.getByRole('button', { name: 'Close 2 Workspaces', exact: true }).click();
  await expect(question).toHaveCount(0);

  // The new tab is selected only on the desktop that opened it.
  await expect(tabsOf(app).first()).toHaveAttribute('aria-selected', 'true');
  await expect(tabsOf(other).last()).toHaveAttribute('aria-selected', 'true');
  // Keep typing in the original tab while the other client changes its index.
  const original = await tabsOf(app).first().getAttribute('data-tab-pane');
  expect(original).toBeTruthy();
  await tabsOf(app).first().dblclick();
  await tabsOf(app).first().locator('input').fill('build log');
  await tabsOf(other).first().click({ button: 'right' });
  await other.getByRole('menuitem', { name: 'Move Right', exact: true }).click();
  const moved = tabsOf(app).last();
  await expect(moved).toHaveAttribute('data-tab-pane', original!);
  await expect(moved.locator('input')).toHaveValue('build log');
  await expect(moved).toHaveAttribute('aria-selected', 'true');
  await expect(tabsOf(other).first()).toHaveAttribute('aria-selected', 'true');
  await moved.locator('input').press('Enter');
  await expect(tabsOf(other).last()).toContainText('build log');

  const layout = await term.layout();
  expect(layout.workspaces).toHaveLength(2);
  const placed = layout.workspaces!.flatMap((w) => w.tabs?.flatMap((t) => leafTerminals(t.root)) ?? []);
  expect(placed.sort()).toEqual([first, second, added].sort());
  const live = await term.live();
  expect(live.map((t) => t.address).sort()).toEqual(placed);
  for (const record of live) expect((record.labels as Record<string, unknown> | undefined)?.closing).toBeFalsy();
});
