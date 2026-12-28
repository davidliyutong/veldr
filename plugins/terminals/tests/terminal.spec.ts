import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HUB_BIN } from '../../../backend/shared/lib/brand.ts';
import { test, expect } from '../../../e2e/harness/fixtures';
import { cdInTerminal, newTerminalTab, terminalOfPane, startTerminalProbe, expectTerminalProbe } from '../../../e2e/harness/ui';

test('a new tab runs a shell whose input and output go through the page', async ({ app, term }) => {
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await app.keyboard.type('echo round-$((40+2))-trip');
  await app.keyboard.press('Enter');
  await term.waitScreen(addr, /^round-42-trip$/m);
  // The pane's header follows the shell.
  await expect(app.getByRole('toolbar', { name: /^Pane: bash/ })).toBeVisible();
  await app.locator('.pane:has(> .pane-header.focused) .term-host').click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Restart Program' })).toBeVisible();
  await app.keyboard.press('Escape');
  await app.locator('.pane-header.focused .pane-title').dblclick();
  const name = app.locator('.pane-title-edit');
  await name.fill('build shell');
  await name.press('Enter');
  await expect.poll(async () => (await term.terminals()).find((t) => t.address === addr)?.labels).toMatchObject({ name: 'build shell' });

  // Programs launched outside the layout are offered by the machine menu.
  await term.call('terminal.run', { argv: ['/bin/sh'], labels: { name: 'other shell' } });
  await app.locator('.machine[data-machine="local"] .machine-head').click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Other Terminals (1)' }).hover();
  await app.getByRole('menuitem', { name: 'other shell' }).click();
  await expect(app.locator('.pane-header.focused .pane-title')).toHaveText('other shell');
});

test('the command opens a folder as a workspace, once', async ({ app, instance, term }) => {
  const dir = join(instance.work, 'project');
  mkdirSync(dir, { recursive: true });
  await newTerminalTab(app);
  const from = await terminalOfPane(term, 1);
  await cdInTerminal(app, term, from, instance.work);
  const workspaces = async () => (await term.layout()).workspaces?.map((w) => w.cwd) ?? [];
  const before = (await workspaces()).length;
  await app.keyboard.type(`${HUB_BIN} project`);
  await app.keyboard.press('Enter');
  await expect.poll(async () => (await workspaces()).slice(before)).toEqual([dir]);
  const shown = app.locator('.pane-header.focused .pane-path');
  await expect(shown).toContainText('project');
  // Again from the new workspace's own terminal: it is that workspace already.
  await expect(app.locator('.pane:has(> .pane-header.focused) .term-host textarea')).toBeFocused();
  await app.keyboard.type(`${HUB_BIN} . && echo opened-$((40+2))`);
  await app.keyboard.press('Enter');
  await expect
    .poll(async () => {
      const own = (await term.terminals()).filter((t) => t.address !== from);
      const screens = await Promise.all(own.map((t) => term.call<{ text: string }>('terminal.read', { terminal: t.address })));
      return screens.some((s) => s.text.includes('opened-42'));
    })
    .toBe(true);
  expect((await workspaces()).slice(before)).toEqual([dir]);
});

test('reopening an idle alternate screen delivers the first wheel event as an SGR mouse report', async ({ app, term, remoteClient }) => {
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await startTerminalProbe(app, term, addr, 'wheel');
  await app.reload();
  const host = app.locator('.pane:has(> .pane-header.focused) .term-host');
  await expect(host).toHaveAttribute('data-renderer', /./);
  await expect(host.locator('textarea')).toBeFocused();
  await expectTerminalProbe(host, remoteClient.desktop);
  await host.hover();
  await app.mouse.wheel(0, -100);
  // ESC [ < 64 ; is unambiguous even if the cell size varies by platform.
  await term.waitScreen(addr, /^  received:\s*1b\s+5b\s+3c\s+36\s+34\s+3b/m);
});

test('a running Vim scrolls on the first wheel after a reload, then returns to the shell', async ({ app, term }) => {
  test.skip(!existsSync('/usr/bin/vim'), 'Vim is not installed');
  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  await app.keyboard.type("/usr/bin/vim -Nu NONE -i NONE -n -X -c 'set mouse=a ttymouse=sgr' -c 'call setline(1, range(1000,1299))'");
  await app.keyboard.press('Enter');
  await term.waitScreen(addr, /^1000\n1001/);
  await app.reload();
  const host = app.locator('.pane:has(> .pane-header.focused) .term-host');
  await expect(host.locator('textarea')).toBeFocused();
  await host.hover();
  await app.mouse.wheel(0, 100);
  await term.waitScreen(addr, /^1(?!000)\d{3}\n/);
  await app.keyboard.type(':q!');
  await app.keyboard.press('Enter');
  await term.waitScreen(addr, /^\$ ?$/m);
});
