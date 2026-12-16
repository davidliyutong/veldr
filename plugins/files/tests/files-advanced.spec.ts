import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../../../e2e/harness/fixtures';
import { cdInTerminal, explorer, mod, newTerminalTab, terminalOfPane } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';

test('filename conflict dialog supports Replace, Keep Both, and Skip with verified disk results', async ({ app, instance, term }) => {
  const src = join(instance.work, 'src');
  const dst = join(instance.work, 'dst');
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });

  writeFileSync(join(src, 'a.txt'), 'incoming a\n');
  writeFileSync(join(src, 'b.txt'), 'incoming b\n');
  writeFileSync(join(src, 'c.txt'), 'incoming c\n');

  writeFileSync(join(dst, 'a.txt'), 'original a\n');
  writeFileSync(join(dst, 'b.txt'), 'original b\n');
  writeFileSync(join(dst, 'c.txt'), 'original c\n');

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);

  // Expand src and select all three files.
  const srcRow = tree.locator(`[role="treeitem"][data-path="${src}"]`);
  const dstRow = tree.locator(`[role="treeitem"][data-path="${dst}"]`);
  await expect(srcRow).toBeVisible();
  await expect(dstRow).toBeVisible();
  await srcRow.click();

  const rowA = tree.locator(`[role="treeitem"][data-path="${join(src, 'a.txt')}"]`);
  const rowB = tree.locator(`[role="treeitem"][data-path="${join(src, 'b.txt')}"]`);
  const rowC = tree.locator(`[role="treeitem"][data-path="${join(src, 'c.txt')}"]`);
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();
  await expect(rowC).toBeVisible();

  // Deselect src so only the three files are copied into dst.
  await srcRow.click({ modifiers: [mod] });
  await rowA.click({ modifiers: [mod] });
  await rowB.click({ modifiers: [mod] });
  await rowC.click({ modifiers: [mod] });
  await expect(rowA).toHaveAttribute('aria-selected', 'true');
  await expect(rowB).toHaveAttribute('aria-selected', 'true');
  await expect(rowC).toHaveAttribute('aria-selected', 'true');
  await expect(app.locator('.files-status-text')).toHaveText('3 selected · 3 files');

  // Copy via context menu and paste into dst to trigger the conflict dialog for all three names.
  await rowA.click({ button: 'right' });
  await app.getByRole('menuitem', { name: /^Copy(?:\s+(?:⌘C|Ctrl\+C))?$/ }).click();
  await dstRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: /^Paste(?:\s+(?:⌘V|Ctrl\+V))?$/ }).click();

  const dialog = app.getByRole('dialog', { name: 'Replace or keep both?' });
  const choices: Record<string, 'Replace' | 'Keep Both' | 'Skip'> = {
    'a.txt': 'Replace',
    'b.txt': 'Keep Both',
    'c.txt': 'Skip',
  };
  const handled = new Set<string>();
  for (let i = 0; i < 3; i++) {
    await expect(dialog).toBeVisible();
    const body = (await dialog.locator('.dialog-body').textContent()) ?? '';
    const file = Object.keys(choices).find((name) => body.includes(`“${name}”`) && !handled.has(name));
    expect(file, `unexpected conflict prompt body: ${body}`).toBeTruthy();
    handled.add(file!);
    // All three choices are offered when placing multiple items.
    await expect(dialog.getByRole('button', { name: 'Replace', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Keep Both', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: choices[file!], exact: true }).click();
  }
  await expect(dialog).toHaveCount(0);
  expect([...handled].sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);

  // Verify final files and exact contents on disk.
  await waitFor(() => readFileSync(join(dst, 'a.txt'), 'utf8') === 'incoming a\n' && existsSync(join(dst, 'b copy.txt')), {
    what: 'conflict resolutions written to disk',
  });
  // Replace: overwritten with incoming content; source remains intact.
  expect(readFileSync(join(dst, 'a.txt'), 'utf8')).toBe('incoming a\n');
  expect(readFileSync(join(src, 'a.txt'), 'utf8')).toBe('incoming a\n');
  // Keep Both: original kept alongside the new copy.
  expect(readFileSync(join(dst, 'b.txt'), 'utf8')).toBe('original b\n');
  expect(readFileSync(join(dst, 'b copy.txt'), 'utf8')).toBe('incoming b\n');
  // Skip: original untouched and no duplicate created.
  expect(readFileSync(join(dst, 'c.txt'), 'utf8')).toBe('original c\n');
  expect(existsSync(join(dst, 'c copy.txt'))).toBe(false);
  expect(existsSync(join(dst, 'c-1.txt'))).toBe(false);
  expect(readdirSync(dst).sort()).toEqual(['a.txt', 'b copy.txt', 'b.txt', 'c.txt']);
});

test('two-file diff compares two selected files in ComparePane and swaps sides', async ({ app, instance, term }) => {
  const pageErrors: string[] = [];
  app.on('pageerror', (err) => pageErrors.push(err.message));

  const leftPath = join(instance.work, 'left.txt');
  const rightPath = join(instance.work, 'right.txt');
  writeFileSync(leftPath, 'shared line\nleft only version\nfooter\n');
  writeFileSync(rightPath, 'shared line\nright updated version\nfooter\n');

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);

  const leftRow = tree.locator(`[role="treeitem"][data-path="${leftPath}"]`);
  const rightRow = tree.locator(`[role="treeitem"][data-path="${rightPath}"]`);
  await expect(leftRow).toBeVisible();
  await expect(rightRow).toBeVisible();

  // Select both files and open Compare Selected from the context menu.
  await leftRow.click({ modifiers: [mod] });
  await rightRow.click({ modifiers: [mod] });
  await leftRow.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Compare Selected', exact: true }).click();

  const tab = app.getByRole('tab', { name: /left\.txt ↔ right\.txt/ });
  await expect(tab).toBeVisible();
  await expect(tab).toHaveAttribute('aria-selected', 'true');

  const pane = app.locator('.pane').filter({ has: app.locator('.files-editor .monaco-diff-editor') });
  await expect(pane).toBeVisible();
  const original = pane.locator('.monaco-diff-editor .editor.original .view-lines[role="presentation"]');
  const modified = pane.locator('.monaco-diff-editor .editor.modified .view-lines[role="presentation"]');
  await expect(original).toContainText('left only version');
  await expect(modified).toContainText('right updated version');
  await expect(pane.locator('.monaco-diff-editor .line-delete, .monaco-diff-editor .line-insert').first()).toBeVisible();

  // Swap Sides trades original and modified editors and updates the tab title.
  await pane.getByRole('button', { name: 'Swap Sides' }).click();
  await expect(app.getByRole('tab', { name: /right\.txt ↔ left\.txt/ })).toBeVisible();
  await expect(original).toContainText('right updated version');
  await expect(modified).toContainText('left only version');
  expect(pageErrors).toEqual([]);
});

test('explorer persists per-machine last root and expanded folders across page reload', async ({ app, instance, term }) => {
  const project = join(instance.work, 'project');
  const sub = join(project, 'sub');
  const deep = join(sub, 'deep');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'marker.txt'), 'nested marker\n');
  writeFileSync(join(project, 'root-file.txt'), 'root\n');

  await newTerminalTab(app);
  const addr = await terminalOfPane(term, 1);
  // Start in project/sub so the explorer follows there, then click the project crumb to pin that root (follow=false).
  await cdInTerminal(app, term, addr, sub);
  const tree = await explorer(app);
  const location = app.getByRole('navigation', { name: 'Folder shown' }).locator('[aria-current="location"]');
  await expect(location).toHaveAttribute('data-path', sub);

  // Navigate to the parent subdirectory via the breadcrumb (sets follow=false and persists files.lastRoot).
  await app.getByRole('navigation', { name: 'Folder shown' }).locator(`button[data-path="${project}"]`).click();
  await expect(location).toHaveAttribute('data-path', project);
  await expect(tree.locator(`[role="treeitem"][data-path="${join(project, 'root-file.txt')}"]`)).toBeVisible();

  // Expand sub -> deep so KeptTree persists the expanded folders under this root.
  await tree.locator(`[role="treeitem"][data-path="${sub}"]`).click();
  await expect(tree.locator(`[role="treeitem"][data-path="${deep}"]`)).toBeVisible();
  await tree.locator(`[role="treeitem"][data-path="${deep}"]`).click();
  const marker = tree.locator(`[role="treeitem"][data-path="${join(deep, 'marker.txt')}"]`);
  await expect(marker).toBeVisible();

  // Move the terminal elsewhere so reload must restore from files.lastRoot rather than terminal cwd.
  await app.locator('.pane:has(> .pane-header) .term-host').first().click();
  await cdInTerminal(app, term, addr, instance.work);
  await expect(location).toHaveAttribute('data-path', project);

  // Wait for KeptTree debounced persistence before reloading.
  await waitFor(
    async () =>
      app.evaluate(
        ([wantRoot, wantDeep]) => {
          const rootsKey = Object.keys(localStorage).find((k) => k.endsWith('.ps.files.lastRoot'));
          const treeKey = Object.keys(localStorage).find((k) => k.endsWith('.ps.files.tree'));
          if (!rootsKey || !treeKey) return false;
          const roots = JSON.parse(localStorage.getItem(rootsKey) ?? '{}') as Record<string, string>;
          const kept = JSON.parse(localStorage.getItem(treeKey) ?? '[]') as Array<[string, { expanded?: string[] }]>;
          return roots.local === wantRoot && kept.some(([, v]) => Array.isArray(v?.expanded) && v.expanded.includes(wantDeep));
        },
        [project, deep] as const,
      ),
    { what: 'files.lastRoot and files.tree persisted in localStorage' },
  );

  // Reload the window and assert the explorer restores the saved per-machine root and expanded folders.
  await app.reload();
  const reloadedTree = await explorer(app);
  await expect(app.getByRole('navigation', { name: 'Folder shown' }).locator('[aria-current="location"]')).toHaveAttribute(
    'data-path',
    project,
  );
  await expect(reloadedTree.locator(`[role="treeitem"][data-path="${join(deep, 'marker.txt')}"]`)).toBeVisible();
});

test('a stale copy cannot move a later cut and a skipped file can be pasted again', async ({ app, instance, term }) => {
  for (const name of ['src', 'dst', 'wrong']) mkdirSync(join(instance.work, name));
  const path = (dir: string, file: string) => join(instance.work, dir, file);
  writeFileSync(path('src', 'one.txt'), 'one');
  writeFileSync(path('src', 'two.txt'), 'two');
  writeFileSync(path('dst', 'two.txt'), 'original');
  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), instance.work);
  const tree = await explorer(app);
  const row = (...parts: string[]) => tree.locator(`[role="treeitem"][data-path="${join(instance.work, ...parts)}"]`);
  const capture = (type: 'cut' | 'copy') =>
    tree.evaluate((el, kind) => {
      const data = new DataTransfer();
      if (el.dispatchEvent(new ClipboardEvent(kind, { clipboardData: data, bubbles: true, cancelable: true })))
        throw Error('Clipboard selection not captured');
      return data.types.map((t) => [t, data.getData(t)] as const);
    }, type);
  const paste = (payload: Awaited<ReturnType<typeof capture>>) =>
    tree.evaluate((el, entries) => {
      const data = new DataTransfer();
      for (const [type, value] of entries) data.setData(type, value);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, payload);
  await row('src').click();
  await row('src').click({ modifiers: [mod] });
  await row('src', 'one.txt').click({ modifiers: [mod] });
  const old = await capture('copy');
  await row('src', 'two.txt').click({ modifiers: [mod] });
  const cut = await capture('cut');
  await row('wrong').click();
  await paste(old);
  await row('dst').click();
  await paste(cut);
  const conflict = app.getByRole('dialog', { name: 'Replace or keep both?' });
  await conflict.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect(row('dst', 'one.txt')).toBeVisible();
  expect(readFileSync(path('src', 'two.txt'), 'utf8')).toBe('two');
  expect(existsSync(path('src', 'one.txt'))).toBe(false);
  await paste(cut);
  await conflict.getByRole('button', { name: 'Keep Both', exact: true }).click();
  await expect(row('dst', 'two-1.txt')).toBeVisible();
  expect(readdirSync(join(instance.work, 'wrong'))).toEqual([]);
  expect(readdirSync(join(instance.work, 'src'))).toEqual([]);
  expect(readFileSync(path('dst', 'one.txt'), 'utf8')).toBe('one');
  expect(readFileSync(path('dst', 'two.txt'), 'utf8')).toBe('original');
  expect(readFileSync(path('dst', 'two-1.txt'), 'utf8')).toBe('two');
});
