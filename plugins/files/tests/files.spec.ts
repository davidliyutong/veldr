import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../../../e2e/harness/fixtures';
import { cdInTerminal, explorer, mod, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';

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

  const bar = app.locator('aside.panel .files-crumbs');
  const location = bar.locator('[aria-current="location"]');
  await tree.getByRole('treeitem', { name: 'docs', exact: true }).dblclick();
  await expect(location).toHaveAttribute('data-path', join(instance.work, 'docs'));
  const back = bar.getByRole('button', { name: 'Back', exact: true });
  const forward = bar.getByRole('button', { name: 'Forward', exact: true });
  await back.click();
  await expect(location).toHaveAttribute('data-path', instance.work);
  await forward.click();
  await expect(location).toHaveAttribute('data-path', join(instance.work, 'docs'));
  await back.click();
  await location.click();
  const path = bar.getByRole('textbox', { name: 'Folder path' });
  await path.fill('notes.txt');
  await path.press('Enter');
  await expect(bar.getByRole('alert')).toBeVisible();
  await path.press('Escape');
  await expect(location).toHaveAttribute('data-path', instance.work);
  await expect(forward).toBeEnabled();
  await tree.focus();
  await app.keyboard.press(`${mod}+l`);
  await path.fill('docs/deep');
  await path.press('Enter');
  await expect(location).toHaveAttribute('data-path', join(instance.work, 'docs', 'deep'));
  await expect(forward).toBeDisabled();
  await expect(tree.getByRole('treeitem', { name: 'inner.md' })).toBeVisible();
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

test('disabling Markdown preview keeps unsaved text and the existing undo stack', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const path = join(instance.work, 'draft.md');
  const saved = '# Heading\n\n![Local plot](plot.gif)\n\n';
  writeFileSync(join(instance.work, 'plot.gif'), Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
  writeFileSync(path, saved);
  const tree = await explorer(app);
  await tree.getByRole('treeitem', { name: 'draft.md' }).dblclick();
  const modes = app.getByRole('radiogroup', { name: 'Markdown view mode' });
  await modes.getByRole('radio', { name: 'Split' }).click();
  const lines = app.locator('.files-editor .monaco-editor .view-lines');
  await expect(lines).toContainText('Heading');
  await lines.click();
  await app.keyboard.press(`${mod}+End`);
  await app.keyboard.type('unsaved');
  const preview = app.locator('.files-md-preview');
  await expect(preview).toContainText('unsaved');
  const plot = preview.getByRole('img', { name: 'Local plot' });
  await expect(plot).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => plot.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1);
  const toggle = async (value: boolean) => {
    expect(
      await app.evaluate(
        async (enabled) =>
          (
            await fetch('/api/ui/settings', {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/json',
                'X-Settings-Defs-Rev': String((await (await fetch('/api/ui/settings')).json()).defsRev),
              },
              body: JSON.stringify({ key: 'files.markdownPreview', value: enabled }),
            })
          ).status,
        value,
      ),
    ).toBe(200);
  };
  await toggle(false);
  await expect(modes).toHaveCount(0);
  await expect(preview).toHaveCount(0);
  await expect(lines).toContainText('unsaved');
  await toggle(true);
  await expect(plot).toHaveAttribute('src', /^blob:/);
  await expect(preview).toContainText('unsaved');
  await lines.click();
  await app.keyboard.press(`${mod}+z`);
  await expect(lines).not.toContainText('unsaved');
  await expect(preview).not.toContainText('unsaved');
  expect(readFileSync(path, 'utf8')).toBe(saved);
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

test('New File in a long folder shows the field for the name', async ({ app, instance, term }) => {
  for (let i = 0; i < 150; i++) writeFileSync(join(instance.work, `row-${String(i).padStart(3, '0')}.txt`), '');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  await expect(tree.getByRole('treeitem', { name: 'row-000.txt' })).toBeVisible();
  await tree.focus();
  await app.keyboard.press('End');
  await expect(tree.getByRole('treeitem', { name: 'row-149.txt' })).toBeInViewport();
  await app.getByRole('button', { name: 'New File…' }).click();
  const field = tree.locator('input.files-edit');
  await expect(field).toBeInViewport();
  await app.keyboard.type('zz-new.ts');
  await expect(field).toHaveValue('zz-new.ts');
  await app.keyboard.press('Enter');
  await expect(tree.getByRole('treeitem', { name: 'zz-new.ts' })).toBeInViewport();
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

test('same-name paste waits for both decisions and preserves each selected source', async ({ app, instance, term }) => {
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const existing = join(instance.work, 'notes.txt');
  const beside = join(instance.work, 'notes-1.txt');
  const paste = async () => {
    await tree.getByRole('treeitem', { name: 'notes.txt', exact: true }).click();
    await expect(tree).toBeFocused();
    const handled = await tree.evaluate((el) => {
      const data = new DataTransfer();
      for (const text of ['one', 'second!']) data.items.add(new File([text], 'notes.txt', { type: 'text/plain' }));
      return !el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    });
    expect(handled).toBe(true);
    return app.getByRole('dialog', { name: 'Two selected items have the same name' });
  };
  const destination = app.getByRole('dialog', { name: 'Replace or keep both?' });
  const sources = await paste();
  await sources.getByRole('button', { name: 'Use item 2 instead' }).click();
  await expect(destination).toBeVisible();
  expect(readFileSync(existing, 'utf8')).toBe('first line\n');
  expect(existsSync(beside)).toBe(false);
  await destination.getByText('Cancel', { exact: true }).click();
  await expect(destination).toHaveCount(0);
  await (await paste()).getByRole('button', { name: 'Keep Both' }).click();
  await expect(destination).toBeVisible();
  expect(readFileSync(existing, 'utf8')).toBe('first line\n');
  expect(existsSync(beside)).toBe(false);
  await destination.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect.poll(() => existsSync(beside) && [readFileSync(existing, 'utf8'), readFileSync(beside, 'utf8')]).toEqual(['one', 'second!']);
});
