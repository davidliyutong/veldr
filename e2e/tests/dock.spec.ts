// The dock under the panes (docs/features/04-layout-and-keyboard.md, "The
// rail and the dock"): with no panel at the bottom there is no dock and no
// divider; a panel moved to the bottom from its rail button's menu goes
// below a divider at the rail's bottom edge and shows under the panes,
// beside the right sidebar; Toggle Bottom Panel's key hides it and brings it
// back, from a terminal that has the keyboard too; with two panels at the
// bottom the dock's header names them in tabs, whose menu is their rail
// buttons'; the dock's Move to Right puts a panel back in the right sidebar.
//
// Extended: EXTENDED_TESTS=1 make e2e E2E_ARGS='tests/dock.spec.ts'

import { test, expect } from '../harness/fixtures';
import { focusTerminal, newTerminalTab } from '../harness/ui';

const extended = process.env.EXTENDED_TESTS === '1';

// Each scenario moves panels and starts with the bottom group empty.
// Output ships in that group, so move it using the same menu as a user.
test.use({ appOptions: { isolated: true } });
test.beforeEach(async ({ app }) => {
  const bottom = app.getByRole('group', { name: 'Bottom Panel' });
  await bottom.getByRole('button', { name: 'Output', exact: true }).click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Move to Right' }).click();
  await expect(bottom).toHaveCount(0);
});

/** Toggle Bottom Panel's default key on this system. */
const toggleDock = process.platform === 'darwin' ? 'Meta+j' : 'Control+Shift+j';

(extended ? test : test.skip)('a panel moves to the bottom and back, and its key toggles the dock', async ({ app }) => {
  const rail = app.getByRole('navigation', { name: 'Panels' });
  const explorer = rail.getByRole('button', { name: 'Explorer', exact: true });
  const dock = app.locator('section.dock');
  await expect(explorer).toBeVisible();
  // Nothing at the bottom: the window as it was.
  await expect(rail.locator('.rail-divider')).toHaveCount(0);
  await expect(dock).toHaveCount(0);
  await expect(app.locator('.app')).not.toHaveClass(/with-dock/);

  // Moved from its button's menu: below the divider, at the rail's bottom edge.
  await explorer.click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Move to Bottom' }).click();
  await expect(rail.locator('.rail-divider')).toHaveCount(1);
  const bottom = rail.getByRole('group', { name: 'Bottom Panel' });
  await expect(bottom.getByRole('button', { name: 'Explorer', exact: true })).toBeVisible();
  const railBox = (await rail.boundingBox())!;
  const bottomBox = (await bottom.boundingBox())!;
  expect(railBox.y + railBox.height - (bottomBox.y + bottomBox.height)).toBeLessThanOrEqual(12);
  const topBox = (await rail.locator('.rail-group[data-place="right"]').boundingBox())!;
  expect(topBox.y - railBox.y).toBeLessThanOrEqual(12);

  // Its button shows it under the panes, across their width; the right
  // sidebar keeps its column.
  await explorer.click();
  await expect(dock).toHaveAttribute('data-panel', 'files');
  await expect(dock.locator('.dock-head .ui-panel-header-title')).toHaveText('Explorer');
  await expect(dock.getByRole('tab')).toHaveCount(0);
  await expect(dock.locator('.dock-body')).toBeVisible();
  const panes = (await app.locator('.app > .workspace').boundingBox())!;
  const box = (await dock.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(panes.y + panes.height - 1);
  expect(Math.abs(box.x - panes.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(box.width - panes.width)).toBeLessThanOrEqual(1);
  await expect(app.locator('aside.panel')).toHaveCount(0);

  // The key hides it and brings back the panel it showed.
  await app.keyboard.press(toggleDock);
  await expect(dock).toHaveCount(0);
  await app.keyboard.press(toggleDock);
  await expect(dock).toHaveAttribute('data-panel', 'files');

  // Back to the right from the dock's header.
  await dock.getByRole('button', { name: 'Move to Right', exact: true }).click();
  await expect(dock).toHaveCount(0);
  await expect(app.locator('aside.panel[data-panel="files"]')).toBeVisible();
  await expect(rail.locator('.rail-divider')).toHaveCount(0);
  await expect(app.locator('.app')).not.toHaveClass(/with-dock/);
  // Nothing at the bottom: the key has no dock to show.
  await app.keyboard.press(toggleDock);
  await expect(dock).toHaveCount(0);
});

(extended ? test : test.skip)('two panels at the bottom are tabs of the dock’s header; its key works from a terminal', async ({ app }) => {
  const rail = app.getByRole('navigation', { name: 'Panels' });
  const dock = app.locator('section.dock');
  for (const name of ['Explorer', 'Source Control']) {
    await rail.getByRole('button', { name, exact: true }).click({ button: 'right' });
    await app.getByRole('menuitem', { name: 'Move to Bottom' }).click();
  }
  const bottom = rail.getByRole('group', { name: 'Bottom Panel' });
  await expect(bottom.getByRole('button')).toHaveCount(2);
  await bottom.getByRole('button', { name: 'Explorer', exact: true }).click();
  await expect(dock).toHaveAttribute('data-panel', 'files');

  // The tabs, in the rail's order, in the title's place; the one shown selected.
  const tabs = dock.getByRole('tablist', { name: 'Bottom Panel' });
  await expect(tabs.getByRole('tab')).toHaveText(['Explorer', 'Source Control']);
  await expect(tabs.getByRole('tab', { name: 'Explorer' })).toHaveAttribute('aria-selected', 'true');
  await expect(dock.locator('.dock-head .ui-panel-header-title')).toBeHidden();
  // A tab shows its panel here.
  await tabs.getByRole('tab', { name: 'Source Control' }).click();
  await expect(dock).toHaveAttribute('data-panel', 'git');
  await expect(bottom.getByRole('button', { name: 'Source Control', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // From a terminal that has the keyboard, the key hides the dock and brings it back.
  await newTerminalTab(app);
  await focusTerminal(app);
  await app.keyboard.press(toggleDock);
  await expect(dock).toHaveCount(0);
  await app.keyboard.press(toggleDock);
  await expect(dock).toHaveAttribute('data-panel', 'git');

  // A tab's menu is its rail button's: Move to Right leaves one at the
  // bottom, and its title again.
  await tabs.getByRole('tab', { name: 'Explorer' }).click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Move Down' })).toBeVisible();
  await app.getByRole('menuitem', { name: 'Move to Right' }).click();
  await expect(dock.getByRole('tab')).toHaveCount(0);
  await expect(dock.locator('.dock-head .ui-panel-header-title')).toHaveText('Source Control');
  await expect(bottom.getByRole('button')).toHaveCount(1);
});

for (const direction of ['standard', 'reversed', 'auto', 'disabled']) {
  test.describe(`tool wheel ${direction}`, () => {
    test.use({
      appOptions: {
        isolated: true,
        desktopSettings: {
          'appearance.wheelSteps': direction !== 'disabled',
          'layout.swipeTools': direction === 'disabled' ? 'standard' : direction,
        },
      },
    });
    (extended ? test : test.skip)('steps only the right or bottom group under the pointer', async ({ app }) => {
      const rail = app.getByRole('navigation', { name: 'Panels' });
      const right = rail.locator('.rail-group[data-place="right"] .rail-button');
      const bottom = rail.locator('.rail-group[data-place="bottom"] .rail-button');
      const delta = direction === 'reversed' || (direction === 'auto' && process.platform !== 'darwin') ? -40 : 40;
      await expect(right.first()).toBeVisible();
      const step = async (buttons: typeof right) => {
        const first = buttons.first(),
          second = buttons.nth(1);
        if ((await first.getAttribute('aria-pressed')) !== 'true') await first.click();
        await expect(first).toHaveAttribute('aria-pressed', 'true');
        await first.hover();
        const event = app.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              window.addEventListener('wheel', (e) => resolve(e.defaultPrevented), { once: true });
            }),
        );
        await app.mouse.wheel(0, delta);
        expect(await event).toBe(direction !== 'disabled');
        if (direction !== 'disabled') {
          await expect(second).toHaveAttribute('aria-pressed', 'true');
          await second.hover();
          await app.mouse.wheel(0, -delta);
        }
        await expect(first).toHaveAttribute('aria-pressed', 'true');
      };
      await step(right);
      for (const name of ['Explorer', 'Source Control']) {
        await rail.getByRole('button', { name, exact: true }).click({ button: 'right' });
        await app.getByRole('menuitem', { name: 'Move to Bottom' }).click();
      }
      await expect(bottom).toHaveCount(2);
      const active = right.and(app.locator('[aria-pressed=true]'));
      if (!(await active.count())) await right.first().click();
      const before = await active.getAttribute('data-panel');
      await step(bottom);
      await expect(active).toHaveAttribute('data-panel', before!);
    });
  });
}
