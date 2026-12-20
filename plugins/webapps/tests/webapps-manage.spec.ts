// Web Apps sidebar & settings management (docs/features/45-web-apps.md):
//
// - Multi-select Web Apps in the sidebar via Cmd/Ctrl-click, Shift-click, and
//   selection mode (SelectToggle) without launching browser tabs; batch remove
//   via both the selection bar and the multi-row context menu, undone in one
//   step by the Undo toast.
// - Rename a Web App in place in the sidebar (double-click on its name with
//   Escape cancel + Enter commit, and F2 keyboard rename) and from Settings ›
//   Web Apps & Profiles (via row context menu -> Edit).

import { switchHot } from '../../../e2e/harness/settings';
import { expect, test } from '../../../e2e/harness/fixtures';
import { clickBarAction, mod } from '../../../e2e/harness/ui';
import { openWebAppSettings, saveWebApps, webApps } from '../../../e2e/harness/webApps';

// Mutates Web Apps on the Electron app's built-in local Hub: run in an isolated Electron instance.
test.use({ appOptions: { isolated: true } });

const SEED = {
  profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
  apps: [
    { id: 'console', name: 'Console', url: 'https://console.example.com/', profile: 'work' },
    { id: 'mail', name: 'Mail', url: 'https://mail.example.com/' },
    { id: 'docs', name: 'Docs', url: 'https://docs.example.com/' },
  ],
};

test.beforeEach(async ({ remoteClient }) => {
  await switchHot(remoteClient.desktop, 'browser', false);
  await saveWebApps(remoteClient.desktop, SEED);
});

test('Web Apps sidebar multi-select and batch remove with single Undo', async ({ app, remoteClient }) => {
  const section = app.locator('[data-panel-section="webapps"]');
  const rows = section.locator('[role="row"][data-sel-id]');
  await expect(rows).toHaveCount(3);

  const tabs = app.getByRole('tablist', { name: 'Tabs' }).getByRole('tab');
  const tabsBefore = await tabs.count();

  // 1. Cmd/Ctrl-click and Shift-click select multiple apps without opening browser tabs.
  await rows.nth(0).click({ modifiers: [mod] });
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await expect(tabs).toHaveCount(tabsBefore);
  await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(rows.nth(2)).toHaveAttribute('aria-selected', 'false');

  // Selection bar appears with count (overflowing actions into More Actions in the narrow sidebar).
  const bar = section.locator('.ui-selection-bar');
  await expect(bar.locator('.ui-selection-count')).toHaveText('2 selected');

  // Multi-row context menu offers Remove 2 Apps -> removes both and shows single Undo toast.
  await rows.nth(1).click({ button: 'right' });
  await app.getByRole('menuitem', { name: 'Remove 2 Apps', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(section.getByTestId('webapp-launch-docs')).toBeVisible();

  const afterRemove = await webApps(remoteClient.desktop);
  expect(afterRemove.apps.map((a) => a.id)).toEqual(['docs']);

  // Undo toast restores both removed Web Apps in one action.
  const undoToast = app.locator('.ui-toast', { hasText: 'Removed 2 apps' });
  await expect(undoToast).toBeVisible();
  await undoToast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(3);
  const afterUndo = await webApps(remoteClient.desktop);
  expect(afterUndo.apps.map((a) => a.id)).toEqual(['console', 'mail', 'docs']);

  // 2. Selection mode toggle (SelectToggle) selects all and batch-removes via SelectionBar action.
  await section.locator('[data-select-toggle]').click();
  await expect(bar).toBeVisible();
  await bar.locator('[data-select-all]').check();
  await expect(bar.locator('.ui-selection-count')).toHaveText('3 selected');
  await clickBarAction(app, bar, 'Remove 3 Apps');
  await expect(rows).toHaveCount(0);
  await expect(section).toContainText('No Web Apps configured.');

  // Restore all 3 via Undo and leave selection mode cleanly.
  await app.locator('.ui-toast', { hasText: 'Removed 3 apps' }).getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(3);
  await bar.locator('[data-selection-done]').click();
  await expect(bar).toHaveCount(0);
});

test('Web App rename in place (double-click, Escape cancel, F2) and via Settings row context menu', async ({ app, remoteClient }) => {
  const section = app.locator('[data-panel-section="webapps"]');
  const consoleItem = section.getByTestId('webapp-launch-console');
  const mailRow = section.locator('[role="row"][data-sel-id="mail"]');
  await expect(consoleItem).toBeVisible();
  await expect(mailRow).toBeVisible();

  // 1. Double-click on the app's name opens inline rename; Escape cancels without saving.
  await consoleItem.locator('.webapps-item-name').dblclick();
  const renameInput = section.locator('input.webapps-item-rename, .webapps-item-rename input');
  await expect(renameInput).toBeVisible();
  await expect(renameInput).toBeFocused();
  await renameInput.fill('Should Not Save');
  await renameInput.press('Escape');
  await expect(renameInput).toHaveCount(0);
  await expect(consoleItem.locator('.webapps-item-name')).toHaveText('Console');

  // 2. Double-click again and press Enter -> saves and persists.
  await consoleItem.locator('.webapps-item-name').dblclick();
  await expect(renameInput).toBeVisible();
  await renameInput.fill('Cloud Console');
  await renameInput.press('Enter');
  await expect(renameInput).toHaveCount(0);
  await expect(consoleItem.locator('.webapps-item-name')).toHaveText('Cloud Console');

  const savedName = async (id: string) => (await webApps(remoteClient.desktop)).apps.find((a) => a.id === id)?.name;
  await expect.poll(() => savedName('console')).toBe('Cloud Console');

  // 3. F2 on a focused Web App row renames it in place.
  await mailRow.focus();
  await app.keyboard.press('F2');
  await expect(renameInput).toBeVisible();
  await renameInput.fill('Team Mail');
  await renameInput.press('Enter');
  await expect(renameInput).toHaveCount(0);
  await expect(section.getByTestId('webapp-launch-mail').locator('.webapps-item-name')).toHaveText('Team Mail');

  await expect.poll(() => savedName('mail')).toBe('Team Mail');

  // 4. Settings › Browser › Web Apps & Profiles: row context menu -> Edit -> rename persisted.
  const settings = await openWebAppSettings(app);

  const docsRow = settings.getByTestId('webapps-app-row-docs');
  await expect(docsRow).toBeVisible();
  await docsRow.click({ button: 'right' });
  await expect(app.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Open with profile…', exact: true })).toBeVisible();
  await expect(app.getByRole('menuitem', { name: 'Copy Address', exact: true })).toBeVisible();
  await app.getByRole('menuitem', { name: 'Edit', exact: true }).click();

  const nameField = settings.getByTestId('webapps-app-name');
  await expect(nameField).toHaveValue('Docs');
  await nameField.fill('API Docs');
  await nameField.press('Enter');

  await expect(settings.getByTestId('webapps-select-app-docs')).toHaveText('API Docs');
  await expect(section.getByTestId('webapp-launch-docs').locator('.webapps-item-name')).toHaveText('API Docs');
  const finalDoc = await webApps(remoteClient.desktop);
  expect(finalDoc.apps.map((a) => [a.id, a.name])).toEqual([
    ['console', 'Cloud Console'],
    ['mail', 'Team Mail'],
    ['docs', 'API Docs'],
  ]);
});
