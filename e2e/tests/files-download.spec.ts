// @covers-plugin files transfers
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { openPromise } from 'yauzl';
import { expect, test } from '../harness/fixtures';
import { cdInTerminal, explorer, mod, newTerminalTab, terminalOfPane } from '../harness/ui';
import { waitFor } from '../harness/wait';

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
  const zip = await waitFor(() => openPromise(zipPath), { what: 'valid batch export bundle.zip', timeout: 30_000 });
  const entries: Record<string, string> = {};
  try {
    for await (const entry of zip.eachEntry()) {
      if (!entry.fileName.endsWith('/')) entries[entry.fileName] = await text(await zip.openReadStreamPromise(entry));
    }
  } finally {
    zip.close();
  }

  expect(entries).toEqual({
    'alpha.txt': 'alpha payload\n',
    'beta.txt': 'beta payload\n',
    'nested/gamma.txt': 'gamma nested payload\n',
  });
});
