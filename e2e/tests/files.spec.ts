import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../harness/fixtures';
import { cdInTerminal, explorer, mod, newTerminalTab, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

test.beforeEach(async ({ instance }) => {
  mkdirSync(join(instance.work, 'docs', 'deep'), { recursive: true });
  writeFileSync(join(instance.work, 'notes.txt'), 'first line\n');
  writeFileSync(join(instance.work, 'docs', 'deep', 'inner.md'), '# Inner\n');
});

test('the explorer follows the terminal, opens files and copies with the keyboard', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await expect(tree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible();
  await expect(app.getByRole('navigation', { name: 'Folder shown' }).locator('[aria-current="location"]')).toHaveAttribute(
    'data-path',
    instance.work,
  );

  // A click shows the file in the preview editor and keeps the keyboard in the tree.
  await tree.getByRole('treeitem', { name: 'notes.txt' }).click();
  await expect(app.getByRole('tab', { name: /notes\.txt/ })).toBeVisible();
  await expect(tree).toBeFocused();

  // Copy and paste on the tree: a copy beside it, named as Finder names it.
  await app.keyboard.press(`${mod}+c`);
  await app.keyboard.press(`${mod}+v`);
  await expect(tree.getByRole('treeitem', { name: 'notes copy.txt' })).toBeVisible();
  expect(readFileSync(join(instance.work, 'notes copy.txt'), 'utf8')).toBe('first line\n');

  // A file made outside the page shows with the next poll.
  writeFileSync(join(instance.work, 'later.txt'), '');
  await expect(tree.getByRole('treeitem', { name: 'later.txt' })).toBeVisible();
});

test('the explorer reveals the file of the editor shown again', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'docs' }).click();
  await tree.getByRole('treeitem', { name: 'deep' }).click();
  await tree.getByRole('treeitem', { name: 'inner.md' }).dblclick();
  const editorTab = app.getByRole('tab', { name: /inner\.md/ });
  await expect(editorTab).toHaveAttribute('aria-selected', 'true');

  // Folded away, then the editor's tab shown again: the tree opens the
  // folders that lead to its file and selects it.
  // Collapse Folders: in the header's "⋯" (its button folds there as the
  // panel narrows).
  await app.locator('aside.panel [data-panel-header] [data-action-more]').click();
  await app.getByRole('menuitem', { name: 'Collapse Folders' }).click();
  await expect(tree.getByRole('treeitem', { name: 'inner.md' })).toHaveCount(0);
  await app.getByRole('tab', { name: /^Tab 1/ }).click();
  await editorTab.click();
  const row = tree.getByRole('treeitem', { name: 'inner.md' });
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('aria-selected', 'true');
  await expect(app.getByRole('navigation', { name: 'Folder shown' }).locator('[aria-current="location"]')).toHaveAttribute(
    'data-path',
    instance.work,
  );
});

// The editor's controls are in its pane's header, one row: the Markdown
// view (its words), Save; nothing stacked under the header.
test("the editor's controls are in its pane's header, one row", async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'docs' }).click();
  await tree.getByRole('treeitem', { name: 'deep' }).click();
  await tree.getByRole('treeitem', { name: 'inner.md' }).dblclick();
  const pane = app.locator('.pane').filter({ has: app.locator('.files-editor') });
  const header = pane.locator('.pane-header');
  const modes = header.getByRole('radiogroup', { name: 'Markdown view mode' });
  await expect(modes.getByRole('radio', { name: 'Preview' })).toHaveAttribute('aria-checked', 'true');
  await modes.getByRole('radio', { name: 'Source' }).click();
  await expect(pane.locator('.files-editor .monaco-editor')).toBeVisible();
  // One row: nothing of the editor's own above its text.
  await expect(pane.locator('[data-pane-bar]')).toHaveCount(0);
  // Every control of the header on one line (their middles alike).
  const middles = await header
    .locator('button:visible')
    .evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect()).map((r) => r.top + r.height / 2));
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(2);
});

test('New File creates the file on the machine and the tree selects it', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await expect(tree.getByRole('treeitem', { name: 'notes.txt' })).toBeVisible();
  await app.getByRole('button', { name: 'New File…' }).click();
  await app.keyboard.type('fresh.ts');
  await app.keyboard.press('Enter');
  await waitFor(() => existsSync(join(instance.work, 'fresh.ts')), { what: 'fresh.ts on disk' });
  await expect(tree.getByRole('treeitem', { name: 'fresh.ts' })).toBeVisible();
});

test('the editor keeps its undo history while its tab is not shown', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'notes.txt' }).dblclick();
  const editorTab = app.getByRole('tab', { name: /notes\.txt/ });
  await expect(editorTab).toHaveAttribute('aria-selected', 'true');
  const lines = app.locator('.files-editor .monaco-editor .view-lines');
  await expect(lines).toContainText('first line');

  // Typed and saved: the text is clean, and undo still takes the typing back.
  await lines.click();
  await app.keyboard.press(`${mod}+End`);
  await app.keyboard.type('typed');
  await app.keyboard.press(`${mod}+s`);
  await waitFor(() => readFileSync(join(instance.work, 'notes.txt'), 'utf8').includes('typed'), { what: 'the saved text' });
  await expect(app.locator('.files-dirty')).toHaveCount(0);

  // Another tab and back: the editor is mounted again.
  await app.getByRole('tab', { name: /^Tab 1/ }).click();
  await editorTab.click();
  await expect(lines).toContainText('typed');
  await lines.click();
  await app.keyboard.press(`${mod}+z`);
  await expect(lines).not.toContainText('typed');
  await expect(app.locator('.files-dirty')).toHaveCount(1);
  await app.keyboard.press(`${mod}+Shift+z`);
  await expect(lines).toContainText('typed');
});

test('a file opened again has the undo history it had when its editor closed', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'notes.txt' }).dblclick();
  const editorTab = app.getByRole('tab', { name: /notes\.txt/ });
  const lines = app.locator('.files-editor .monaco-editor .view-lines');
  await expect(lines).toContainText('first line');
  await lines.click();
  await app.keyboard.press(`${mod}+End`);
  await app.keyboard.type('typed');
  await app.keyboard.press(`${mod}+s`);
  await waitFor(() => readFileSync(join(instance.work, 'notes.txt'), 'utf8').includes('typed'), { what: 'the saved text' });

  await editorTab.getByRole('button', { name: /close/i }).click();
  await expect(editorTab).toHaveCount(0);
  await tree.getByRole('treeitem', { name: 'notes.txt' }).dblclick();
  await expect(lines).toContainText('typed');
  await lines.click();
  await app.keyboard.press(`${mod}+z`);
  await expect(lines).not.toContainText('typed');
});

// A one-page PDF; pdf.js rebuilds its cross-reference table.
const PDF = [
  '%PDF-1.4',
  '1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj',
  '2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj',
  '3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200]>> endobj',
  'trailer <</Root 1 0 R>>',
  '%%EOF',
  '',
].join('\n');

test("a PDF shown leaves the rest of the UI as it was: pdf.js's stylesheet stays in its view", async ({ app, instance, term }) => {
  writeFileSync(join(instance.work, 'paper.pdf'), PDF);
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  // pdf.js's stylesheet as written restyled the left sidebar as its own
  // floating one (background, border, radius, shadow, padding, 239px wide)
  // and the page's color scheme as the system's.
  const look = () =>
    app.evaluate(() => {
      const sidebar = document.querySelector('aside.sidebar')!;
      const s = getComputedStyle(sidebar);
      return {
        background: s.backgroundColor,
        border: s.borderTopWidth,
        radius: s.borderTopRightRadius,
        shadow: s.boxShadow,
        padding: s.paddingTop,
        width: Math.round(sidebar.getBoundingClientRect().width),
        scheme: getComputedStyle(document.documentElement).colorScheme,
      };
    });
  const before = await look();
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'paper.pdf' }).click();
  await expect(app.locator('.pdf-view .pdfViewer .page').first()).toBeVisible();
  expect(await look()).toEqual(before);
});
