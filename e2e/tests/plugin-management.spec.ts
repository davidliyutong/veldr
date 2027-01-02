// @covers-plugin statistics basket quicklook latex pdf
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { type PackageSnapshot, packageRoutes } from '../../packages/hub-contract/src/plugins';
import { test, expect } from '../harness/fixtures';
import { openPluginSettings, pluginCli } from '../harness/plugins';
import { mod } from '../harness/ui';

function manager(page: Page) {
  const row = (id: string) => page.locator(`[data-package="${id}"]`);
  const choose = async (file: string, id?: string) => {
    const button = id ? row(id).locator('[data-package-update]') : page.locator('[data-plugin-install]');
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
    await picker.setFiles(file);
  };
  const review = (action: string) => page.locator(`[data-package-review="${action}"]`);
  const approve = async (action: string) => review(action).locator('[data-answer=confirm]').click();
  const details = async (id: string) => {
    const button = row(id).locator('[data-package-expand]');
    await expect(button).toBeVisible();
    if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
    return row(id).locator('[data-package-details]');
  };
  return { row, choose, review, approve, details };
}

function bump(src: string, version: string) {
  const path = join(src, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...manifest, version }));
}

test.describe('package management', () => {
  test.use({ appOptions: { isolated: true } });

  test('installs reviewed dependencies across source folders and protects them until the dependent is removed', async ({ desktop }) => {
    const { home, win } = desktop;
    const cli = pluginCli(home.work, home.env());
    const key = join(home.work, 'publisher.pem');
    const dir = join(home.work, 'apps'),
      deps = join(home.work, 'helpers');
    mkdirSync(dir);
    mkdirSync(deps);
    cli('keygen', key);
    const src = join(home.work, 'sourceclient');
    const helper = join(home.work, 'sourcehelper');
    cli('init', src);
    cli('init', helper);
    const manifest = join(src, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), dependencies: { sourcehelper: '^1' } }));
    cli('pack', src, '--out', join(dir, 'app.zip'), '--key', key);
    const other = join(home.work, 'sourceother');
    cli('init', other);
    const companion = cli('pack', other, '--out', join(dir, 'other.zip'), '--key', key);
    const extra = join(home.work, 'moretools');
    cli('init', extra);
    cli('pack', extra, '--out', join(dir, 'more.zip'), '--key', key);
    const dependency = cli('pack', helper, '--out', join(deps, 'helper.zip'));
    const { row, details, review, approve } = manager(win);
    const list = await openPluginSettings(win);
    await expect((await details('pdf')).locator('[data-package-uninstall]')).toBeDisabled();
    const sources = list.locator('[data-plugin-sources]');
    const manage = win.locator('.settings-nav button[data-page="plugins"]');
    await sources.click();
    await expect(list.locator('[data-package-source="builtin"] [data-source-package="latex"]')).toContainText('Preinstalled');
    const add = async (directory: string, id: string) => {
      await win.getByRole('textbox', { name: 'Absolute folder path' }).fill(directory);
      await list.locator('[data-source-add]').click();
      await expect(list.locator(`[data-source-package="${id}"]`)).toBeVisible();
    };
    await add(dir, 'sourceclient');
    const install = list.locator('[data-source-package="sourceclient"] [data-source-install]');
    await install.click();
    await expect(win.locator('[data-package-error="dependency"]')).toContainText('sourcehelper');
    await win.keyboard.press('Escape');
    await add(deps, 'sourcehelper');
    const search = list.getByRole('textbox', { name: 'Filter plugins' });
    const status = (name: string) => list.getByRole('radio', { name, exact: true }).click();
    await status('Not installed');
    await expect(list.locator('[data-source-package="latex"]')).toHaveCount(0);
    await search.fill('source');
    await list.locator('[data-select-all]').check();
    await list.locator('[data-source-package="sourcehelper"] input[type=checkbox]').uncheck();
    await list.locator('[data-install-selected]').click();
    await expect(review('install').locator('[data-package-dependency=sourceother]')).toContainText(companion.sha256);
    await expect(review('install').locator('[data-package-dependency=sourcehelper]')).toContainText(dependency.sha256);
    await approve('install');
    await expect(review('unsigned')).toContainText('credentials');
    await approve('unsigned');
    await expect(list.locator('[data-source-package="sourceclient"]')).toHaveCount(0);
    await status('Installed');
    for (const id of ['sourceclient', 'sourcehelper', 'sourceother'])
      await expect(list.locator(`[data-source-package="${id}"]`)).toContainText('Installed');
    await expect(search).toHaveValue('source');
    const uninstallSelected = list.locator('[data-uninstall-selected]');
    await list.locator('[data-source-package="sourcehelper"] input[type=checkbox]').check();
    await expect(uninstallSelected).toBeDisabled();
    await list.locator('[data-source-package="sourceclient"] input[type=checkbox]').check();
    await uninstallSelected.click();
    await expect(review('uninstall').locator('[data-remove-package]')).toHaveCount(2);
    await win.keyboard.press('Escape');
    await status('All');
    await search.fill('moretools');
    const next = list.locator('[data-source-package="moretools"]');
    await next.locator('[data-source-install]').click();
    await approve('install');
    await expect(next).toContainText('Installed');
    await expect(search).toHaveValue('moretools');
    await search.fill('source');
    await manage.click();
    await expect(row('sourceclient')).toBeVisible();
    const installed = await details('sourcehelper');
    await expect(installed).toContainText('sourceclient');
    await expect(installed.locator('[data-package-uninstall]')).toBeDisabled();
    await expect(row('sourcehelper').getByRole('switch')).toBeDisabled();
    await expect(installed.locator('[data-node-sync=local]')).toContainText('Synced · 1.0.0');
    bump(helper, '1.1.0');
    cli('pack', helper, '--out', join(deps, 'helper.zip'), '--key', key);
    await sources.click();
    await list.locator('[data-source-package="sourcehelper"] [data-source-install]').click();
    await expect(review('update')).toContainText('1.1.0');
    await approve('update');
    await expect(list.locator('[data-source-package="sourcehelper"]')).toContainText('Installed');
    await expect(search).toHaveValue('source');
    await list
      .locator('[data-package-source]')
      .filter({ has: win.locator('[data-source-package="sourcehelper"]') })
      .locator('[data-source-remove]')
      .click();
    await expect(list.locator('[data-source-package="sourcehelper"]')).toHaveCount(0);
    await manage.click();
    await expect(row('sourcehelper')).toContainText('1.1.0');
    await (await details('sourceclient')).locator('[data-package-uninstall]').click();
    await approve('uninstall');
    await expect(row('sourceclient')).toHaveCount(0);
    await expect(row('sourcehelper').getByRole('switch')).toBeEnabled();
    await expect((await details('sourcehelper')).locator('[data-package-uninstall]')).toBeEnabled();
    await search.fill('source');
    for (const id of ['sourcehelper', 'sourceother']) await row(id).locator('input[type=checkbox]').first().check();
    await uninstallSelected.click();
    await expect(review('uninstall').locator('[data-remove-package="sourcehelper"]')).toContainText('1.1.0');
    await approve('uninstall');
    await expect(row('sourcehelper')).toHaveCount(0);
    await expect(row('sourceother')).toHaveCount(0);
    await search.clear();
    await expect(row('moretools')).toBeVisible();
  });

  test('reviews an unsigned ZIP twice, verifies signed updates and reports the live processes and Node receipt', async ({ desktop }) => {
    const { home, win } = desktop;
    const hub = await desktop.hubPid();
    const cli = pluginCli(home.work, home.env());
    const src = join(home.work, 'sample');
    const file = join(home.work, 'sample.zip');
    const key = join(home.work, 'publisher.pem');
    cli('init', src);
    const unsigned = cli('pack', src, '--out', file);
    const { row, choose, review, approve, details } = manager(win);
    const list = await openPluginSettings(win);
    const inventory = () => win.evaluate(async (path) => (await (await fetch(path)).json()) as PackageSnapshot, packageRoutes.workspace);
    await expect(row('basket')).toBeVisible();
    await expect(row('statistics')).toBeVisible();
    await expect(list.locator('[data-package]')).toHaveCount((await inventory()).plugins.length);
    await choose(file);
    await expect(review('install')).toContainText('unsigned');
    await expect(review('install')).toContainText(unsigned.sha256);
    await approve('install');
    await expect(review('unsigned')).toContainText('credentials');
    await win.keyboard.press('Escape');
    await expect(review('unsigned')).toHaveCount(0);
    expect((await inventory()).plugins.some((p) => p.id === 'sample')).toBe(false);
    await choose(file);
    await approve('install');
    await approve('unsigned');
    await expect(row('sample')).toContainText('Unsigned');
    const pane = await details('sample');
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 1.0.0');
    const process = (await inventory()).processes.find((p) => p.id === 'sample');
    expect(process?.host).toBe('extension');
    expect(process?.pid).not.toBe(hub);
    await expect(pane).toContainText('PID ' + process?.pid);
    await win.keyboard.press(`${mod}+Shift+p`);
    await win.getByRole('combobox', { name: /Type a command/ }).fill('sample');
    await win.getByRole('option', { name: /sample · Say hello/ }).click();
    await expect(win.getByText('👋 sample', { exact: true }).first()).toBeVisible();
    const utility = (await desktop.processes()).find((p) => p.name === 'Extension Host' && p.type === 'Utility');
    expect(utility?.pid).toBeGreaterThan(0);
    await expect(pane).toContainText('PID ' + utility?.pid);

    bump(src, '1.1.0');
    const update = cli('pack', src, '--out', file);
    await choose(file, 'sample');
    await approve('update');
    await expect(review('unsigned')).toContainText('Update anyway');
    await expect(review('unsigned')).toContainText(update.sha256);
    // Replacing the file while the warning is open must not change
    // the bytes installed by this confirmation.
    bump(src, '2.0.0');
    const publisher = cli('keygen', key);
    const signed = cli('pack', src, '--key', key, '--out', file);
    expect(signed.signer).toBe(publisher.signer);
    await approve('unsigned');
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 1.1.0');
    await expect(pane).toContainText(update.sha256);
    await choose(file, 'sample');
    await expect(review('update')).toContainText('1.1.0 → 2.0.0');
    await expect(review('update')).toContainText(signed.signer);
    await approve('update');
    await expect(row('sample')).toContainText('Signed');
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 2.0.0');

    bump(src, '3.0.0');
    cli('pack', src, '--out', file);
    await choose(file, 'sample');
    await expect(win.locator('[data-package-error=signer_changed]')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(row('sample')).toContainText('2.0.0');
    cli('pack', src, '--key', key, '--out', file);
    await choose(file);
    await expect(review('update')).toContainText('same signing key');
    await approve('update');
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 3.0.0');
    await pane.locator('[data-package-uninstall]').click();
    await approve('uninstall');
    await expect(row('sample')).toHaveCount(0);
    await list.locator('[data-plugin-nodes]').click();
    await expect(list.locator('[data-node-sync="local"]')).not.toContainText('sample');
    expect(await desktop.hubPid()).toBe(hub);
  });

  test('the reviewed version stays live until Restart Plugins commits a queued replacement or removal', async ({ desktop }) => {
    const { home, win } = desktop;
    const cli = pluginCli(home.work, home.env());
    const src = join(home.work, 'reloadsample');
    const file = join(home.work, 'reloadsample.zip');
    const key = join(home.work, 'publisher.pem');
    cli('init', src);
    cli('keygen', key);
    const path = join(src, 'manifest.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.hub.reload = true;
    writeFileSync(path, JSON.stringify(manifest));
    cli('pack', src, '--key', key, '--out', file);
    const { row, choose, review, approve, details } = manager(win);
    const list = await openPluginSettings(win);
    await choose(file);
    await approve('install');
    const pane = await details('reloadsample');
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 1.0.0');
    bump(src, '1.1.0');
    cli('pack', src, '--key', key, '--out', file);
    await choose(file, 'reloadsample');
    await expect(review('update')).toContainText('1.1.0');
    cli('uninstall', 'quicklook', '--instance', home.name);
    await expect(row('quicklook')).toHaveCount(0);
    await approve('update');
    await expect(win.locator('[data-package-error=changed]')).toBeVisible();
    await win.keyboard.press('Escape');
    await choose(file, 'reloadsample');
    await approve('update');
    const restart = async () => {
      await list.locator('[data-plugin-restart] button').click();
      const dialog = win.getByRole('dialog', { name: 'Restart plugins on this hub?' });
      await expect(dialog).toContainText('reloadsample');
      await dialog.getByRole('button', { name: 'Restart Plugins', exact: true }).click();
    };
    await expect(row('reloadsample')).toContainText('1.1.0 will take effect');
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 1.0.0');
    await restart();
    await expect(pane.locator('[data-node-sync="local"]')).toContainText('Synced · 1.1.0');
    await pane.locator('[data-package-uninstall]').click();
    await approve('uninstall');
    await expect(row('reloadsample')).toContainText('Will be removed');
    await restart();
    await expect(row('reloadsample')).toHaveCount(0);
  });

  test('a paired window reviews locally before sending a signed ZIP to a headless Hub and approves device code separately', async ({
    app,
    remoteClient,
    instance,
  }) => {
    const home = remoteClient.desktop.home;
    const cli = pluginCli(home.work, home.env());
    const key = join(home.work, 'publisher.pem');
    const src = join(home.work, 'sharedplugin');
    const file = join(home.work, 'sharedplugin.zip');
    cli('init', src);
    cli('keygen', key);
    const { sha256 } = cli('pack', src, '--key', key, '--out', file);
    const { row, choose, review, approve, details } = manager(app);
    const list = await openPluginSettings(app);
    const workspace = async () =>
      (await instance.api<PackageSnapshot>('GET', packageRoutes.workspace)).plugins.find((p) => p.id === 'sharedplugin');
    await choose(file);
    await expect(review('install')).toContainText('workspace Hub');
    expect(await workspace()).toBeUndefined();
    await approve('install');
    await expect.poll(workspace).toMatchObject({ digest: sha256 });
    const pane = await details('sharedplugin');
    await expect(pane).toContainText('not installed locally');
    const node = pane.locator('[data-node-sync="local"]');
    await expect(node).toContainText('Synced · 1.0.0');
    const toggle = row('sharedplugin').getByRole('switch');
    await toggle.click();
    await expect(node).toContainText('Not deployed');
    await toggle.click();
    await expect(node).toContainText('Synced · 1.0.0');
    await list.getByRole('radio', { name: 'This device' }).click();
    await expect(row('sharedplugin')).toHaveCount(0);
    await choose(file);
    await expect(review('install')).toContainText('This device');
    await approve('install');
    await expect(row('sharedplugin')).toContainText('Signed');
    await expect(toggle).toHaveCount(0);
    await (await details('sharedplugin')).locator('[data-package-uninstall]').click();
    await approve('uninstall');
    await expect(row('sharedplugin')).toHaveCount(0);
    expect(await workspace()).toMatchObject({ digest: sha256 });
  });
});
