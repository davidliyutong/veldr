import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../../../e2e/harness/fixtures';
import { git, gitConfig, repo } from '../../../e2e/harness/git';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';

test('Git panel marquee box-selects multiple changed rows and batch-stages the selection', async ({ app, instance, term }) => {
  gitConfig(instance);
  const dir = join(instance.work, 'marquee-repo');
  repo(instance, dir, {
    'a.txt': 'a\n',
    'b.txt': 'b\n',
    'c.txt': 'c\n',
    'd.txt': 'd\n',
  });
  writeFileSync(join(dir, 'a.txt'), 'a modified\n');
  writeFileSync(join(dir, 'b.txt'), 'b modified\n');
  writeFileSync(join(dir, 'c.txt'), 'c modified\n');
  writeFileSync(join(dir, 'd.txt'), 'd modified\n');

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
  const panel = await showPanel(app, 'Source Control');
  const changesTree = panel.getByRole('tree', { name: 'Changes' });
  const unstaged = panel.locator('.git-section-changes');
  const staged = panel.locator('.git-section-staged');
  const row = (section: typeof unstaged, path: string) => section.locator(`[role="treeitem"][data-path="${path}"]`);

  const rowA = row(unstaged, 'a.txt');
  const rowB = row(unstaged, 'b.txt');
  const rowC = row(unstaged, 'c.txt');
  const rowD = row(unstaged, 'd.txt');
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();
  await expect(rowC).toBeVisible();
  await expect(rowD).toBeVisible();

  // Drag a marquee box across a.txt, b.txt, and c.txt (leaving d.txt outside the band).
  const boxA = (await rowA.boundingBox())!;
  const boxC = (await rowC.boundingBox())!;
  const startX = boxA.x + 28;
  const startY = boxA.y + boxA.height * 0.4;
  const endX = boxC.x + 96;
  const endY = boxC.y + boxC.height * 0.6;

  await app.mouse.move(startX, startY);
  await app.mouse.down();
  await app.mouse.move(endX, endY, { steps: 12 });

  // While sweeping, the marquee rectangle is visible and covers exactly a.txt..c.txt.
  await expect(changesTree.locator('.ui-marquee')).toBeVisible();
  await expect(rowA).toHaveAttribute('aria-selected', 'true');
  await expect(rowB).toHaveAttribute('aria-selected', 'true');
  await expect(rowC).toHaveAttribute('aria-selected', 'true');
  await expect(rowD).toHaveAttribute('aria-selected', 'false');

  await app.mouse.up();
  await expect(changesTree.locator('.ui-marquee')).toHaveCount(0);

  // Selection persists after pointer release (trailing click is swallowed).
  await expect(rowA).toHaveAttribute('aria-selected', 'true');
  await expect(rowB).toHaveAttribute('aria-selected', 'true');
  await expect(rowC).toHaveAttribute('aria-selected', 'true');
  await expect(rowD).toHaveAttribute('aria-selected', 'false');

  // Batch-stage the marquee selection via the row context menu.
  await rowB.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Stage Changes', exact: true }).click();

  await expect(row(staged, 'a.txt')).toBeVisible();
  await expect(row(staged, 'b.txt')).toBeVisible();
  await expect(row(staged, 'c.txt')).toBeVisible();
  await expect(row(staged, 'd.txt')).toHaveCount(0);
  await expect(row(unstaged, 'd.txt')).toBeVisible();
  await expect(row(unstaged, 'a.txt')).toHaveCount(0);

  // Confirm git index on disk matches the batch stage.
  await waitFor(
    () => git(instance, dir, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean).join(',') === 'a.txt,b.txt,c.txt',
    { what: 'marquee-selected files staged in git index' },
  );
  expect(git(instance, dir, 'diff', '--name-only').trim()).toBe('d.txt');
});

test('pressing Escape during a Git marquee drag cancels and restores the prior selection', async ({ app, instance, term }) => {
  gitConfig(instance);
  const dir = join(instance.work, 'marquee-cancel');
  repo(instance, dir, {
    'one.txt': '1\n',
    'two.txt': '2\n',
    'three.txt': '3\n',
  });
  writeFileSync(join(dir, 'one.txt'), '1 changed\n');
  writeFileSync(join(dir, 'two.txt'), '2 changed\n');
  writeFileSync(join(dir, 'three.txt'), '3 changed\n');

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), dir);
  const panel = await showPanel(app, 'Source Control');
  const changesTree = panel.getByRole('tree', { name: 'Changes' });
  const rowOne = changesTree.locator('[role="treeitem"][data-path="one.txt"]');
  const rowTwo = changesTree.locator('[role="treeitem"][data-path="two.txt"]');
  const rowThree = changesTree.locator('[role="treeitem"][data-path="three.txt"]');
  await expect(rowOne).toBeVisible();
  await expect(rowThree).toBeVisible();

  // Select three.txt first, then start a marquee over one.txt..two.txt and press Escape.
  await rowThree.click();
  await expect(rowThree).toHaveAttribute('aria-selected', 'true');

  const boxOne = (await rowOne.boundingBox())!;
  const boxTwo = (await rowTwo.boundingBox())!;
  await app.mouse.move(boxOne.x + 28, boxOne.y + boxOne.height * 0.4);
  await app.mouse.down();
  await app.mouse.move(boxTwo.x + 88, boxTwo.y + boxTwo.height * 0.6, { steps: 10 });
  await expect(changesTree.locator('.ui-marquee')).toBeVisible();
  await expect(rowOne).toHaveAttribute('aria-selected', 'true');
  await expect(rowTwo).toHaveAttribute('aria-selected', 'true');

  await app.keyboard.press('Escape');
  await app.mouse.up();

  await expect(changesTree.locator('.ui-marquee')).toHaveCount(0);
  await expect(rowOne).toHaveAttribute('aria-selected', 'false');
  await expect(rowTwo).toHaveAttribute('aria-selected', 'false');
  await expect(rowThree).toHaveAttribute('aria-selected', 'true');
});
