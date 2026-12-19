import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '../../../e2e/harness/fixtures';
import { openDocument, tearOff } from '../../../e2e/harness/documents';
import { mod } from '../../../e2e/harness/ui';

const lines = (page: Page) => page.locator('.pane:not(.kept) .files-editor .view-lines').first();
test('two auxiliary editors share typing, undo and saving', async ({ remoteClient, instance }) => {
  const { win, desktop } = remoteClient;
  const path = join(instance.work, 'shared.txt');
  writeFileSync(path, 'initial');
  async function open() {
    await openDocument(win, { plugin: 'files', kind: 'editor', path, preview: true });
    await expect(lines(win)).toContainText('initial');
    const child = await tearOff(desktop, win);
    await expect(child.locator('.view-lines')).toContainText('initial');
    return child;
  }
  const first = await open();
  const second = await open();
  await first.locator('.view-lines').click();
  await first.keyboard.press(mod + '+End');
  await first.keyboard.type('draft');
  await expect(second.locator('.view-lines')).toContainText('draft');
  await second.locator('.view-lines').click();
  await second.keyboard.press(mod + '+z');
  await expect(first.locator('.view-lines')).not.toContainText('draft');
  await second.keyboard.type('changed');
  await expect(first.locator('.view-lines')).toContainText('changed');
  await first.locator('.view-lines').click();
  await first.keyboard.press(mod + '+s');
  await expect.poll(() => readFileSync(path, 'utf8')).toContain('changed');
});
