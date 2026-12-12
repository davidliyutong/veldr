import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expect, test } from '../harness/fixtures';
import { cdInTerminal, explorer, mod, newTerminalTab, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

/** Reads a ZIP archive's central directory and returns entry names mapped to UTF-8 text. */
function readZipTextEntries(buf: Buffer): Record<string, string> {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('missing ZIP EOCD signature');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error(`bad central directory header at ${offset}`);
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`bad local header at ${localOffset}`);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data =
      method === 0
        ? raw
        : method === 8
          ? inflateRawSync(raw)
          : (() => {
              throw new Error(`unsupported ZIP method ${method}`);
            })();
    out[name] = data.toString('utf8');
  }
  return out;
}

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

test('batch export zip downloads a valid zip archive with all selected files and folders', async ({
  app,
  instance,
  remoteClient,
  term,
}) => {
  const bundle = join(instance.work, 'bundle');
  const nested = join(bundle, 'nested');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(bundle, 'alpha.txt'), 'alpha payload\n');
  writeFileSync(join(bundle, 'beta.txt'), 'beta payload\n');
  writeFileSync(join(nested, 'gamma.txt'), 'gamma nested payload\n');
  writeFileSync(join(bundle, 'excluded.txt'), 'must not be in zip\n');

  const savedDir = join(instance.home, 'downloads');
  mkdirSync(savedDir, { recursive: true });
  await remoteClient.desktop.saveDownloadsTo(savedDir);

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), bundle);
  const tree = await explorer(app);

  const rowAlpha = tree.locator(`[role="treeitem"][data-path="${join(bundle, 'alpha.txt')}"]`);
  const rowBeta = tree.locator(`[role="treeitem"][data-path="${join(bundle, 'beta.txt')}"]`);
  const rowNested = tree.locator(`[role="treeitem"][data-path="${nested}"]`);
  await expect(rowAlpha).toBeVisible();
  await expect(rowBeta).toBeVisible();
  await expect(rowNested).toBeVisible();

  // Select alpha.txt, beta.txt, and nested/ (leaving excluded.txt unselected) and trigger Download.
  await rowAlpha.click({ modifiers: [mod] });
  await rowBeta.click({ modifiers: [mod] });
  await rowNested.click({ modifiers: [mod] });
  await rowAlpha.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Download', exact: true }).click();

  const zipPath = join(savedDir, 'bundle.zip');
  const entries = await waitFor(
    () => {
      if (!existsSync(zipPath)) return undefined;
      const buf = readFileSync(zipPath);
      if (buf.length < 22) return undefined;
      try {
        return readZipTextEntries(buf);
      } catch {
        return undefined;
      }
    },
    { what: 'valid batch export bundle.zip', timeout: 30_000 },
  );

  expect(entries).toEqual({
    'alpha.txt': 'alpha payload\n',
    'beta.txt': 'beta payload\n',
    'nested/gamma.txt': 'gamma nested payload\n',
  });
});
