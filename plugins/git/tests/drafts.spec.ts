import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../../../e2e/harness/fixtures';
import { openDocument, tearOff } from '../../../e2e/harness/documents';
import { git, gitConfig, repo } from '../../../e2e/harness/git';
import { mod, explorer, showPanel, cdInTerminal, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';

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

test('discarding a tracked change keeps edits made in the other window after review', async ({ app, instance, remoteClient, term }) => {
  const dir = join(instance.work, 'repo'),
    path = join(dir, 'a.txt');
  gitConfig(instance);
  repo(instance, dir, { 'a.txt': 'base' });
  writeFileSync(path, 'changed');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
  const panel = await showPanel(app, 'Source Control');
  const row = panel.locator('.git-section-changes [role="treeitem"][data-path="a.txt"]');
  await openDocument(app, { plugin: 'files', kind: 'editor', path });
  await expect(app.locator('.files-editor .view-lines')).toHaveText('changed');
  const child = await tearOff(remoteClient.desktop, app);
  const editor = child.locator('.files-editor .view-lines');
  await expect(editor).toHaveText('changed');
  await editor.click();
  await child.keyboard.press(mod + '+End');
  await child.keyboard.type('reviewed');
  await expect(editor).toHaveText('changedreviewed');
  await row.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Discard Changes' }).click();
  await app.getByRole('dialog').getByRole('button', { name: 'Discard Changes' }).click();
  const review = app.getByRole('dialog');
  await expect(review).toContainText(path);
  await editor.click();
  await child.keyboard.press(mod + '+End');
  await child.keyboard.type('newer');
  await expect(editor).toHaveText('changedreviewednewer');
  await review.getByRole('button', { name: 'Don’t Save' }).click();
  await expect(() => expect(readFileSync(path, 'utf8')).toBe('base')).toPass({ timeout: 10_000 });
  await expect(editor).toHaveText('changedreviewednewer');
  await editor.click();
  await child.keyboard.press(mod + '+s');
  await expect(child.locator('[data-notice="conflict"]')).toBeVisible();
  expect(readFileSync(path, 'utf8')).toBe('base');
  await child.locator('[data-pane-close]').click();
  await child.getByRole('button', { name: 'Don’t Save' }).click();
  await expect.poll(() => child.isClosed()).toBe(true);
});

test('index saves and a worktree rename wait for each other across windows', async ({ app, instance, remoteClient, term }) => {
  const dir = join(instance.work, 'repo'),
    path = join(dir, 'one.txt'),
    dest = join(dir, 'two.txt');
  gitConfig(instance);
  repo(instance, dir, { 'one.txt': 'initial' });
  writeFileSync(path, 'staged');
  git(instance, dir, 'add', 'one.txt');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
  const tree = await explorer(app);
  await openDocument(app, { plugin: 'git', kind: 'diff', mode: 'staged', repo: dir, path: 'one.txt' });
  // Initial editor focus dismisses the tab menu if the diff is still loading.
  await expect(app.locator('.pane:not(.kept) .git-diff .modified .view-lines:not(.line-delete)')).toContainText('staged');
  const child = await tearOff(remoteClient.desktop, app);
  const edited = child.locator('.git-diff .modified .view-lines:not(.line-delete)');
  await expect(edited).toContainText('staged');
  const save = async (text: string) => {
    await edited.click();
    await child.keyboard.press(mod + '+End');
    await child.keyboard.type(text);
    await expect(edited).toContainText(text);
    await child.keyboard.press(mod + '+s');
  };
  // Delay only delivery of the real machine's first save and move receipts.
  const gate = await app.evaluateHandle(() => {
    const original = window.fetch;
    const calls: string[] = [];
    const release: Array<() => void> = [];
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const name = url.pathname.endsWith('/p/git/writeIndex') ? 'index' : url.pathname.endsWith('/p/files/rename') ? 'rename' : undefined;
      if (!name) return original.call(window, input, init);
      const n = calls.push(name);
      const response = await original.call(window, input, init);
      if (n <= 2 && response.ok)
        await new Promise<void>((resume) => {
          release.push(resume);
        });
      return response;
    };
    return {
      state: () => ({ calls, waiting: release.length }),
      next: () => release.shift()?.(),
      restore: () => {
        window.fetch = original;
        for (const resume of release) resume();
      },
    };
  });
  const state = () => gate.evaluate((g) => g.state());
  try {
    await save('first');
    await expect.poll(state).toEqual({ calls: ['index'], waiting: 1 });
    expect(readFileSync(path, 'utf8')).toBe('stagedfirst');
    await tree.getByRole('treeitem', { name: 'one.txt' }).click({ button: 'right' });
    await app.getByRole('menuitem', { name: /^Rename/ }).click();
    const field = tree.locator('input').first();
    await field.fill('two.txt');
    await field.press('Enter');
    await expect(field).toBeHidden();
    expect((await state()).calls).toEqual(['index']);
    await gate.evaluate((g) => g.next());
    await expect.poll(state).toEqual({ calls: ['index', 'rename'], waiting: 1 });
    expect(readFileSync(dest, 'utf8')).toBe('stagedfirst');
    await save('second');
    expect((await state()).calls).toEqual(['index', 'rename']);
    await gate.evaluate((g) => g.next());
    await expect.poll(() => git(instance, dir, 'show', ':one.txt')).toBe('stagedfirstsecond');
    expect((await state()).calls).toEqual(['index', 'rename', 'index']);
    expect(readFileSync(dest, 'utf8')).toBe('stagedfirst');
    expect(existsSync(path)).toBe(false);
  } finally {
    await gate.evaluate((g) => g.restore());
    await gate.dispose();
  }
  await child.locator('[data-pane-close]').click();
  await expect.poll(() => child.isClosed()).toBe(true);
});

test('a removed repository leaves its staged draft available for copying without touching a replacement', async ({ app, instance }) => {
  const dir = join(instance.work, 'original'),
    moved = join(instance.work, 'moved');
  gitConfig(instance);
  repo(instance, dir, { 'notes.txt': 'head' });
  writeFileSync(join(dir, 'notes.txt'), 'staged');
  git(instance, dir, 'add', 'notes.txt');
  await openDocument(app, { plugin: 'git', kind: 'diff', mode: 'staged', repo: dir, path: 'notes.txt' });
  const edited = app.locator('.git-diff .modified .view-lines:not(.line-delete)');
  await expect(edited).toContainText('staged');
  await edited.click();
  await app.keyboard.press(mod + '+End');
  await app.keyboard.type('draft');
  await expect(edited).toContainText('stageddraft');
  renameSync(dir, moved);
  await app.keyboard.press(mod + '+s');
  const notice = app.getByText('Cannot save. The machine or repository is no longer available.');
  await expect(notice).toBeVisible();
  repo(instance, dir, { 'notes.txt': 'replacement' });
  const clipboard = await app.evaluateHandle(() => {
    const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    return {
      text: () => copied,
      restore: () => {
        if (before) Object.defineProperty(navigator, 'clipboard', before);
        else Reflect.deleteProperty(navigator, 'clipboard');
      },
    };
  });
  try {
    await app.getByRole('button', { name: 'Copy contents', exact: true }).click();
    expect(await clipboard.evaluate((c) => c.text())).toBe('stageddraft');
  } finally {
    await clipboard.evaluate((c) => c.restore());
    await clipboard.dispose();
  }
  await expect(notice).toBeVisible();
  await app.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(notice).toHaveCount(0);
  expect(git(instance, dir, 'show', ':notes.txt')).toBe('replacement');
  expect(git(instance, moved, 'show', ':notes.txt')).toBe('staged');
});
