import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../../../e2e/harness/fixtures';
import { git, gitConfig, repo } from '../../../e2e/harness/git';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../../../e2e/harness/ui';

test('a foreground fetch answers the SSH prompt while the original request is still running', async ({ app, instance, term }) => {
  gitConfig(instance);
  const local = join(instance.work, 'checkout');
  const origin = join(instance.home, 'origin');
  repo(instance, local, { 'local.txt': 'local\n' });
  repo(instance, origin, { 'remote.txt': 'remote\n' });
  // Exercise the packaged askpass helper without real credentials or a network connection.
  const ssh = join(instance.home, 'test-ssh');
  writeFileSync(
    ssh,
    `#!/bin/sh
answer=$("$SSH_ASKPASS" "Password:") || exit 1
[ "$answer" = fixture ] || exit 1
exec git upload-pack "${origin}"
`,
    { mode: 0o700 },
  );
  git(instance, local, 'config', 'core.sshCommand', ssh);
  git(instance, local, 'config', 'ssh.variant', 'simple');
  git(instance, local, 'remote', 'add', 'origin', 'ssh://fixture.invalid/repo');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), local);
  const panel = await showPanel(app, 'Source Control');
  await expect(panel.getByRole('button', { name: 'Repository' })).toHaveText('checkout');
  await panel.locator('[data-panel-header] [data-action-more]').click();
  await app.getByRole('menuitem', { name: 'Fetch', exact: true }).click();
  const input = app.locator('.git-auth input[type="password"]');
  await input.fill('fixture');
  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect.poll(() => git(instance, local, 'branch', '-r')).toContain('origin/main');
});

test('the Git panel finds a submodule and a nested repository and switches to them', async ({ app, instance, term }) => {
  gitConfig(instance);
  const lib = join(instance.home, 'lib-origin');
  repo(instance, lib, { 'lib.txt': 'lib\n' });
  const main = join(instance.work, 'app');
  repo(instance, main, { 'README.md': '# app\n' });
  git(instance, main, 'submodule', 'add', '-q', lib, 'vendor/lib');
  git(instance, main, 'commit', '-q', '-m', 'add lib');
  repo(instance, join(main, 'tools', 'nested'), { 'tool.txt': 'tool\n' });
  // A change in each.
  writeFileSync(join(main, 'README.md'), '# app\nchanged\n');
  writeFileSync(join(main, 'vendor', 'lib', 'lib.txt'), 'lib changed\n');
  writeFileSync(join(main, 'tools', 'nested', 'tool.txt'), 'tool changed\n');

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), main);
  const panel = await showPanel(app, 'Source Control');
  // The repository is in the header's scope row: following the focused
  // pane, or pinned to the one chosen.
  const repoPick = panel.getByRole('button', { name: 'Repository' });
  const changes = panel.getByRole('tree', { name: 'Changes' });
  const row = (path: string) => changes.locator(`[role="treeitem"][data-path="${path}"]`);
  await expect(row('README.md')).toBeVisible();
  await expect(repoPick).toHaveText('app');
  const sub = row('vendor/lib');
  const nested = row('tools/nested/');
  await expect(sub).toBeVisible();
  await expect(nested).toBeVisible();

  // Enter on the submodule's row opens it: its own changes.
  await changes.focus();
  for (let i = 0; i < 5 && (await sub.getAttribute('aria-selected')) !== 'true'; i++) await app.keyboard.press('ArrowDown');
  await expect(sub).toHaveAttribute('aria-selected', 'true');
  await app.keyboard.press('Enter');
  await expect(repoPick).toHaveText('lib');
  await expect(row('lib.txt')).toBeVisible();

  // Back to the superproject through the scope selector (which pins it),
  // then the nested repository by its row's button.
  await repoPick.click();
  await app.getByRole('option', { name: /^app/ }).click();
  await expect(repoPick).toHaveText('app');
  await nested.hover();
  await nested.getByRole('button', { name: 'Open Repository' }).click();
  await expect(repoPick).toHaveText('nested');
  await expect(row('tool.txt')).toBeVisible();

  // The other tabs: the history of the nested repository, then back to
  // following the pane.
  await panel.getByRole('tab', { name: /^History/ }).click();
  await expect(panel.getByRole('grid', { name: 'Recent Commits' })).toContainText('init');
  await panel.getByRole('tab', { name: /^Changes/ }).click();
  await repoPick.click();
  await app.getByRole('option', { name: /^Follow Pane/ }).click();
  await expect(repoPick).toHaveText('app');
});

test('the Git panel shows History below Changes, and back in its tabs', async ({ app, instance, term }) => {
  gitConfig(instance);
  const main = join(instance.work, 'app');
  repo(instance, main, { 'README.md': '# app\n' });
  writeFileSync(join(main, 'README.md'), '# app\nchanged\n');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), main);
  const panel = await showPanel(app, 'Source Control');
  const changes = panel.getByRole('tree', { name: 'Changes' });
  const commits = panel.getByRole('grid', { name: 'Recent Commits' });
  const historyTab = panel.getByRole('tab', { name: /^History/ });
  const section = panel.locator('section[data-view-block="history"]');
  const hint = app.locator('.ui-drop-hint:not([hidden])');
  await expect(changes.locator('[data-path="README.md"]')).toBeVisible();

  // The tab dragged onto the lower half of the panel's body: a section of
  // its own below the tabs, both shown at once.
  await historyTab.hover();
  await app.mouse.down();
  const body = (await panel.locator('[data-view-block="*"]').boundingBox())!;
  await app.mouse.move(body.x + body.width / 2, body.y + body.height * 0.8, { steps: 10 });
  await expect(app.locator('.ui-panel-views-ghost')).toHaveText('History');
  await expect(hint).toHaveText('Show below the tabs');
  await app.mouse.up();
  await expect(hint).toHaveCount(0);
  await expect(section).toBeVisible();
  await expect(historyTab).toHaveCount(0);
  await expect(section.getByRole('grid', { name: 'Recent Commits' })).toContainText('initial');
  await expect(changes.locator('[data-path="README.md"]')).toBeVisible();

  // Its header dragged back onto the row of tabs: a tab again, the one shown.
  await section.locator('.ui-panel-views-toggle').hover();
  await app.mouse.down();
  const row = (await panel.locator('[data-view-tabs]').boundingBox())!;
  await app.mouse.move(row.x + row.width / 2, row.y + row.height / 2, { steps: 10 });
  await expect(hint).toHaveText('Move back to the tabs');
  await app.mouse.up();
  await expect(section).toHaveCount(0);
  await expect(historyTab).toHaveAttribute('aria-selected', 'true');
  await expect(commits).toContainText('initial');

  // The menus' way: the tab's Show Separately Below, the section's Move Back to Tabs.
  await historyTab.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Show Separately Below' }).click();
  await expect(section).toBeVisible();
  await section.locator('[data-action-more]').click();
  await app.getByRole('menuitem', { name: 'Move Back to Tabs' }).click();
  await expect(section).toHaveCount(0);
  await expect(historyTab).toHaveAttribute('aria-selected', 'true');
});
