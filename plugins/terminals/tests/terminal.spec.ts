import { test, expect } from '../../../e2e/harness/fixtures';
import { newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';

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
