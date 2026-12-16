// @covers-plugin files git
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '../harness/fixtures';
import { git, gitConfig, repo } from '../harness/git';
import { newTerminalTab, terminalOfPane, cdInTerminal, explorer, mod, showPanel } from '../harness/ui';

// An optional older build of the headless hub only. The desktop's own
// hub and renderer stay on this build in both cases.
const legacy = process.env.E2E_LEGACY_SAVE_HUB;
for (const executable of legacy ? [undefined, resolve(legacy)] : [undefined]) {
  test.describe(executable ? 'legacy hub' : 'current hub', () => {
    test.use({ instanceOptions: { executable } });
    for (const staged of [false, true]) {
      test('save protects ' + (staged ? 'the staged entry' : 'the file on disk'), async ({ app, term, instance }) => {
        gitConfig(instance);
        const dir = join(instance.work, 'changes');
        const path = join(dir, 'notes.txt');
        repo(instance, dir, { 'notes.txt': 'initial\n' });
        writeFileSync(path, 'before\n');
        git(instance, dir, 'add', 'notes.txt');
        const index = () => git(instance, dir, 'show', ':notes.txt');
        await newTerminalTab(app);
        await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
        if (staged) {
          const panel = await showPanel(app, 'Source Control');
          await panel.locator('.git-section-staged [role="treeitem"][data-path="notes.txt"]').click();
        } else {
          const tree = await explorer(app);
          await tree.getByRole('treeitem', { name: 'notes.txt' }).dblclick();
        }
        // The modified editor is the last visible side, also in inline mode.
        const editor = app
          .locator(staged ? '.git-diff-host .monaco-editor .view-lines:visible' : '.files-editor .monaco-editor .view-lines')
          .last();
        await expect(editor).toContainText('before');
        await editor.click();
        await app.keyboard.press(mod + '+a');
        await app.keyboard.type('draft');
        const dirty = app.locator(staged ? '.git-dirty' : '.files-dirty');
        await expect(dirty).toBeVisible();
        await app.keyboard.press(mod + '+s');
        if (executable) {
          await expect(app.getByText(/Update the paired Hub and reconnect/).first()).toBeVisible();
          await expect(dirty).toBeVisible();
          await expect(editor).toContainText('draft');
          expect(readFileSync(path, 'utf8')).toBe('before\n');
          expect(index()).toBe('before\n');
        } else {
          await expect(dirty).toHaveCount(0);
          expect(readFileSync(path, 'utf8').trim()).toBe('draft');
          expect(index().trim()).toBe(staged ? 'draft' : 'before');
        }
      });
    }
  });
}

test('worktree diff and normal editor share an unsaved document and save without staging', async ({ app, term, instance }) => {
  gitConfig(instance);
  const dir = join(instance.work, 'working-copy');
  const path = join(dir, 'shared.txt');
  repo(instance, dir, { 'shared.txt': 'base\n' });
  writeFileSync(path, '\ufeffworking\r\n');
  const index = () => git(instance, dir, 'show', ':shared.txt');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
  const panel = await showPanel(app, 'Source Control');
  await panel.locator('.git-section-changes [role="treeitem"][data-path="shared.txt"]').click();
  const diff = app.locator('.git-diff-host .monaco-editor .view-lines:visible').last();
  await expect(diff).toContainText('working');
  await diff.click();
  await app.keyboard.press(mod + '+a');
  await app.keyboard.type('fromDiff');
  await expect(app.locator('.git-dirty')).toBeVisible();
  expect(readFileSync(path, 'utf8')).toBe('\ufeffworking\r\n');
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'shared.txt' }).dblclick();
  const source = app.locator('.files-editor .monaco-editor .view-lines:visible');
  await expect(source).toContainText('fromDiff');
  await expect(app.locator('.files-dirty')).toBeVisible();
  await source.click();
  await app.keyboard.press(mod + '+a');
  await app.keyboard.type('fromEditor');
  await app.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toBe('\ufefffromEditor');
  await app.getByRole('tab', { name: /shared\.txt.*Working Tree/ }).click();
  await expect(diff).toContainText('fromEditor');
  await expect(app.locator('.git-dirty')).toHaveCount(0);
  await diff.click();
  await app.keyboard.press(mod + '+a');
  await app.keyboard.type('lastEdit');
  await app.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toBe('\ufefflastEdit');
  expect(index()).toBe('base\n');
});
