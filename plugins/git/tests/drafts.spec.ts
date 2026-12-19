import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../../../e2e/harness/fixtures';
import { openDocument, tearOff } from '../../../e2e/harness/documents';
import { git, gitConfig, repo } from '../../../e2e/harness/git';
import { mod, showPanel, cdInTerminal, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';

for (const close of ['diff', 'file']) {
  test('the last editable presentation asks when closing the ' + close + ' first', async ({ remoteClient, instance, term }) => {
    const { desktop, win } = remoteClient;
    const dir = join(instance.work, 'repo'),
      path = join(dir, 'a.txt');
    gitConfig(instance);
    repo(instance, dir, { 'a.txt': 'initial' });
    writeFileSync(path, 'edited');
    await openDocument(win, { plugin: 'files', kind: 'editor', path });
    const lines = win.locator('.pane:not(.kept) .files-editor .view-lines');
    await expect(lines).toContainText('edited');
    const child = await tearOff(desktop, win);
    await openDocument(win, { plugin: 'git', kind: 'diff', repo: dir, path: 'a.txt', mode: 'worktree', preview: true });
    const changed = win.locator('.pane:not(.kept) .git-diff .modified .view-lines:not(.line-delete)');
    await expect(changed).toContainText('edited');
    await changed.click();
    await win.keyboard.press(mod + '+End');
    await win.keyboard.type('draft');
    await expect(child.locator('.view-lines')).toContainText('draft');
    const [first, last] = close === 'diff' ? [win, child] : [child, win];
    await first.locator('.pane:not(.kept) [data-pane-close]').click();
    if (first === child) await expect.poll(() => child.isClosed()).toBe(true);
    else await expect(changed).toHaveCount(0);
    await last.locator('.pane:not(.kept) [data-pane-close]').click();
    await last.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => readFileSync(path, 'utf8')).toContain('draft');
    await expect.poll(async () => JSON.stringify(await term.layout())).not.toContain('a.txt');
    await expect.poll(() => child.isClosed()).toBe(true);
  });
}
test('Source Control leaves a child’s edited preview open on the first path', async ({ app, instance, term, remoteClient }) => {
  const dir = join(instance.work, 'repo');
  gitConfig(instance);
  repo(instance, dir, { 'a.txt': 'initial', 'b.txt': 'before' });
  writeFileSync(join(dir, 'a.txt'), 'edited');
  writeFileSync(join(dir, 'b.txt'), 'second');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
  const panel = await showPanel(app, 'Source Control');
  const row = (name: string) => panel.locator('.git-section-changes [role="treeitem"][data-path="' + name + '"]');
  await row('a.txt').click();
  await expect(app.locator('.git-diff .modified .view-lines:not(.line-delete)')).toContainText('edited');
  const child = await tearOff(remoteClient.desktop, app);
  const changed = child.locator('.git-diff .modified .view-lines:not(.line-delete)');
  await changed.click();
  await child.keyboard.press(mod + '+End');
  await child.keyboard.type('draft');
  await row('b.txt').click();
  await expect(app.locator('.pane:not(.kept) .git-diff .modified .view-lines:not(.line-delete)')).toContainText('second');
  await expect(changed).toContainText('draft');
  await child.locator('[data-pane-close]').click();
  await child.getByRole('button', { name: 'Don’t Save' }).click();
  await expect.poll(() => child.isClosed()).toBe(true);
  expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('edited');
});

test('two staged diffs with different HEAD paths share their editable index and only the last close saves', async ({
  remoteClient,
  instance,
}) => {
  const { desktop, win } = remoteClient;
  const dir = join(instance.work, 'repo');
  gitConfig(instance);
  repo(instance, dir, { 'original.txt': 'first baseline', 'second.txt': 'other baseline' });
  const path = join(dir, 'moved.txt');
  git(instance, dir, 'mv', 'original.txt', 'moved.txt');
  writeFileSync(path, 'staged data');
  git(instance, dir, 'add', 'moved.txt');
  const staged = { plugin: 'git', kind: 'diff', mode: 'staged', repo: dir, path: 'moved.txt' };
  const left = win.locator('.pane:not(.kept) .git-diff .original .view-lines').first();
  await openDocument(win, { ...staged, orig: 'original.txt' });
  await expect(left).toContainText('first');
  const child = await tearOff(desktop, win);
  const peer = child.locator('.git-diff .modified .view-lines:not(.line-delete)');
  await expect(peer).toContainText('staged');
  await openDocument(win, { ...staged, orig: 'second.txt' });
  await expect(left).toContainText('other');
  await peer.click();
  await child.keyboard.press(mod + '+End');
  await child.keyboard.type('extra');
  const changed = win.locator('.pane:not(.kept) .git-diff .modified .view-lines:not(.line-delete)');
  await expect(changed).toContainText('extra');
  await child.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
  expect(git(instance, dir, 'show', ':moved.txt')).toBe('staged data');
  await win.locator('.pane:not(.kept) [data-pane-close]').click();
  await win.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => git(instance, dir, 'show', ':moved.txt')).toContain('extra');
  await expect(changed).toHaveCount(0);
});
