import type { PluginsDocument } from '../../../packages/hub-contract/src/plugins';
import { expect, test } from '../../../e2e/harness/fixtures';
import { workbench } from '../../../e2e/harness/workbench';

const seed = process.env.E2E_CODE_SERVER_SEED;
test.use({ desktopOptions: { settings: { 'plugins.vscode.enabled': true }, codeServerSeed: seed } });

test('turning off VS Code confirms the release, and its tab starts another workbench when re-enabled', async ({ desktop }) => {
  test.skip(!seed, 'requires an E2E_CODE_SERVER_SEED with the pinned code-server release');
  test.setTimeout(300_000);
  const { win } = desktop;
  await desktop.localReady();
  await win.locator('[data-new-tab-kinds]').click();
  await win.getByRole('menuitem', { name: 'VS Code' }).click();
  const first = await workbench(desktop);
  const pane = await win.locator('.tab.active').getAttribute('data-tab-pane');
  expect(pane).toBeTruthy();
  const doc = () => desktop.api<PluginsDocument>('GET', '/api/plugins');
  const state = async () => (await doc()).plugins.find((p) => p.id === 'vscode')!.state.kind;
  const before = await doc();
  await win.locator('.sidebar-head button').last().click();
  await win.locator('.settings-nav button[data-page="plugins"]').click();
  const toggle = win.locator('[data-plugin="vscode"] [role="switch"]');
  await toggle.click();
  const dialog = win.getByRole('dialog', { name: 'Turn off VS Code?' });
  await expect(dialog).toContainText('release code-server');
  await expect(dialog).toContainText('no other hub has a VS Code connection open');
  await expect(dialog).toContainText('integrated terminals will end');
  expect(await state()).toBe('active');
  await dialog.getByRole('button', { name: 'Turn Off', exact: true }).click();
  await expect.poll(state, { timeout: 30_000 }).toBe('off');
  await expect.poll(() => desktop.app.evaluate(({ webContents }, id) => Boolean(webContents.fromId(id)), first)).toBe(false);
  expect(
    await win.evaluate(async () => {
      const r = await fetch('/api/m/local/code/stop', { method: 'POST' });
      return [r.status, (await r.json()).error];
    }),
  ).toEqual([404, 'plugin_disabled']);
  await toggle.click();
  await expect.poll(state).toBe('active');
  await win.locator('.tab[data-tab-pane="' + pane + '"]').click();
  expect(await workbench(desktop)).not.toBe(first);
  expect(await doc()).toMatchObject({ generation: before.generation, bootId: before.bootId, hubRestartRequired: false });
});
