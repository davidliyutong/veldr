// @covers-plugin files terminals transfers
// Drops and their keyboard way (docs/features/52-ui-components.md, "Drops
// and cut and paste"): files dragged from the explorer onto a terminal go
// in as their paths, onto a chat's message as attachments, onto another
// machine's terminal or explorer they are copied over first (an upload of
// the status bar's transfers each); a panel dragged onto the panes opens in a pane.
// Every target says what releasing does by the pointer before the drop.
// ⌘X (Ctrl+X) on the rows, then ⌘V where they go, does what the drop does.
// The SSH machine runs in Docker (skipped without it).
//
// Extended: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/drop.spec.ts'

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../harness/fixtures';
import { chatPane, newChat } from '../harness/chat';
import type { Instance } from '../harness/instance';
import { ALIAS, HOME } from '../harness/sshd';
import { TermClient } from '../harness/term';
import { cdInTerminal, explorer, focusTerminal, mod, newTerminalTab, showPanel, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

const extended = process.env.EXTENDED_TESTS === '1';
const it = extended ? test : test.skip;

/** A terminal's paste: ⌘V on macOS; Ctrl+Shift+V elsewhere, as terminals
 * paste (Ctrl+V is the program's). */
const pasteInTerminal = process.platform === 'darwin' ? 'Meta+v' : 'Control+Shift+v';

const hint = (page: Page) => page.locator('.ui-drop-hint:not([hidden])');
/** A row selected without opening it (a click with the modifier). */
const pick = (row: Locator) => row.click({ modifiers: [mod] });
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Drags from one element to another with the pointer (an HTML drag),
 * answering what the target said by the pointer before the release. */
async function dragOnto(page: Page, from: Locator, to: Locator, at?: { x: number; y: number }): Promise<string> {
  await from.hover();
  await page.mouse.down();
  const box = (await to.boundingBox())!;
  const x = box.x + (at?.x ?? box.width / 2);
  const y = box.y + (at?.y ?? box.height / 2);
  await page.mouse.move(x - 20, y - 20, { steps: 8 });
  await page.mouse.move(x, y, { steps: 8 });
  await expect(hint(page)).toBeVisible();
  const said = (await hint(page).textContent()) ?? '';
  await page.mouse.up();
  await expect(hint(page)).toHaveCount(0);
  return said;
}

test.beforeEach(async ({ instance }) => {
  mkdirSync(join(instance.work, 'docs', 'deep'), { recursive: true });
  writeFileSync(join(instance.work, 'notes.txt'), 'first line\n');
  writeFileSync(join(instance.work, 'my notes.md'), '# Mine\n');
  writeFileSync(join(instance.work, 'later.txt'), 'later\n');
  writeFileSync(join(instance.work, 'docs', 'deep', 'inner.md'), '# Inner\n');
});

/** A terminal tab of the machine shown in work, and its address. */
async function terminalIn(page: Page, term: TermClient, dir: string, n = 1): Promise<string> {
  await newTerminalTab(page);
  const addr = await terminalOfPane(term, n);
  await cdInTerminal(page, term, addr, dir);
  return addr;
}

it('files go into a terminal as their paths, dropped or cut and pasted', async ({ app, instance, term }) => {
  const addr = await terminalIn(app, term, instance.work);
  const tree = await explorer(app);
  const host = app.locator('.pane:has(> .pane-header.focused) .term-host');

  // Dropped: the line says so first; the path goes in shell-quoted.
  const said = await dragOnto(app, tree.getByRole('treeitem', { name: 'my notes.md' }), host);
  expect(said).toBe('Insert its path');
  // (The screen as read ends its lines without their trailing spaces.)
  await term.waitScreen(addr, new RegExp(`${escape(`'${instance.work}/my notes.md'`)}$`, 'm'));
  await expect(app.locator('.pane:has(> .pane-header.focused) textarea.term-input')).toBeFocused();
  await app.keyboard.press('Control+u');

  // Cut on the tree, pasted in the terminal: what the drop does.
  await pick(tree.getByRole('treeitem', { name: 'notes.txt' }));
  await app.keyboard.press(`${mod}+x`);
  await focusTerminal(app);
  await app.keyboard.press(pasteInTerminal);
  await term.waitScreen(addr, new RegExp(`${escape(`${instance.work}/notes.txt`)}$`, 'm'));
});

it('a file goes into a chat’s message as an attachment, dropped or cut and pasted', async ({ app, instance, term }) => {
  await terminalIn(app, term, instance.work);
  const tree = await explorer(app);
  await expect(tree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible();
  await newChat(app);
  await expect(chatPane(app)).toBeVisible();
  const pane = app.locator('.pane:has(.chat-pane)');
  const box = pane.locator('.conv-box');

  const said = await dragOnto(app, tree.getByRole('treeitem', { name: 'notes.txt' }), box);
  expect(said).toBe('Attach to the message');
  await expect(pane.locator('.conv-file-chip')).toHaveText(['notes.txt']);

  await pick(tree.getByRole('treeitem', { name: 'my notes.md' }));
  await app.keyboard.press(`${mod}+x`);
  await pane.getByRole('textbox', { name: /^Message to / }).click();
  await app.keyboard.press(`${mod}+v`);
  await expect(pane.locator('.conv-file-chip')).toHaveText(['notes.txt', 'my notes.md']);
});

it('a panel dragged onto the panes opens in a pane, saying so first', async ({ app, instance, term }) => {
  await terminalIn(app, term, instance.work);
  const panel = await showPanel(app, 'Explorer');
  const title = panel.locator('.ui-panel-header-title');
  const host = app.locator('.pane:has(> .pane-header.focused)');
  // A pointer drag: the ghost names the panel, the line what the drop does.
  await title.hover();
  await app.mouse.down();
  const box = (await host.boundingBox())!;
  await app.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2, { steps: 10 });
  await expect(app.locator('.drag-ghost')).toHaveText('Explorer');
  await expect(hint(app)).toHaveText('Open in a pane here');
  await app.mouse.up();
  await expect(hint(app)).toHaveCount(0);
  await expect(app.locator('.pane .ui-panel-header-title', { hasText: 'Explorer' })).toBeVisible();
});

/** The SSH machine of the hub, ready. */
async function remote(inst: Instance) {
  return waitFor(
    async () => {
      const m = (await inst.machines()).find((x) => x.id !== 'local');
      return m?.status === 'ready' ? m : null;
    },
    { what: 'the SSH machine ready', timeout: 60_000 },
  );
}

it('another machine’s files are copied over to its terminal and its explorer, dropped or pasted', async ({ app, instance, term, sshd }) => {
  test.setTimeout(150_000);
  // The explorer has been in work on this machine.
  await terminalIn(app, term, instance.work);
  const tree = await explorer(app);
  await expect(tree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible();

  // The machine, shown, a terminal of it in its home.
  await instance.api('POST', '/api/machines', { target: ALIAS, label: '' });
  const id = (await remote(instance)).id;
  const box = app.locator('.machine').filter({ has: app.locator('.machine-label', { hasText: ALIAS }) });
  await box.locator('.machine-body').getByRole('treeitem', { name: 'Show its terminals' }).click();
  await expect(box.locator('.machine-body .ws-item.selected')).toBeVisible({ timeout: 30_000 });
  const rterm = new TermClient(instance, id);
  try {
    await newTerminalTab(app);
    const raddr = await terminalOfPane(rterm, 1);

    // The sidebar's explorer pinned to this machine: back in work.
    const panel = await showPanel(app, 'Explorer');
    await panel.getByRole('button', { name: 'Machine' }).click();
    await app.getByRole('option').filter({ hasNotText: ALIAS }).filter({ hasNotText: 'Follow Pane' }).first().click();
    await expect(tree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible();

    // A file dropped on the other machine's terminal: copied into its
    // folder first, then its path goes in.
    const host = app.locator('.pane:has(> .pane-header.focused) .term-host');
    const said = await dragOnto(app, tree.getByRole('treeitem', { name: 'notes.txt' }), host);
    expect(said).toBe(`Copy 1 file(s) to ${ALIAS}:~, then insert the paths`);
    await rterm.waitScreen(raddr, new RegExp(`${escape(`${HOME}/notes.txt`)}$`, 'm'), 60_000);
    expect(await sshd.user('cat notes.txt')).toBe('first line\n');

    // The explorer in the other machine's pane: a folder dropped on it is
    // copied there with everything in it.
    await panel.getByRole('button', { name: 'Open in Pane' }).click();
    const paneTree = app.locator('.pane').getByRole('tree', { name: 'Explorer' });
    await expect(paneTree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible();
    const sidebarTree = await explorer(app);
    await expect(sidebarTree.getByRole('treeitem', { name: 'docs' })).toBeVisible();
    const copied = await dragOnto(app, sidebarTree.getByRole('treeitem', { name: 'docs' }), paneTree, { x: 40, y: 200 });
    expect(copied).toBe(`Copy to ${ALIAS}:~`);
    await waitFor(async () => (await sshd.user('cat docs/deep/inner.md 2>/dev/null || true')) === '# Inner\n', {
      what: 'the folder copied over',
      timeout: 60_000,
    });
    await expect(paneTree.getByRole('treeitem', { name: 'docs' })).toBeVisible();

    // Copied on one machine's explorer, pasted on the other's.
    await pick(sidebarTree.getByRole('treeitem', { name: 'later.txt' }));
    await app.keyboard.press(`${mod}+c`);
    await paneTree.getByRole('treeitem', { name: 'docs' }).click();
    await app.keyboard.press(`${mod}+v`);
    await waitFor(async () => (await sshd.user('cat docs/later.txt 2>/dev/null || true')) === 'later\n', {
      what: 'the file pasted over',
      timeout: 60_000,
    });
    // Each copy is an upload of the status bar's transfers: its item, just
    // finished, opens them in a popover.
    await app.locator('[data-transfers-status]').click();
    const transfers = app.locator('.transfers-popover');
    await expect(transfers.getByText('later.txt', { exact: true })).toBeVisible();
    await app.keyboard.press('Escape');
  } finally {
    rterm.close();
  }
});
