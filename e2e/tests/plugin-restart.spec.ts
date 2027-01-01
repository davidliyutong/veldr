// @covers-plugin databases terminals machines gui
import { join } from 'node:path';
import { nextProject, openPluginSettings, pluginCli } from '../harness/plugins';
import type { Page } from '@playwright/test';
import type { PluginsDocument } from '../../packages/hub-contract/src/plugins';
import { expect, test } from '../harness/fixtures';
import type { Instance } from '../harness/instance';
import { paths } from '../harness/paths';
import { TermClient } from '../harness/term';
import { focusTerminal, newTerminalTab, run, terminalOfPane } from '../harness/ui';

const plugins = (hub: Instance) => hub.api<PluginsDocument>('GET', '/api/plugins');
const slot = (doc: PluginsDocument, id: string) => doc.plugins.find((p) => p.id === id)!;
async function confirmation(page: Page) {
  await page.locator('[data-plugin-restart] button').click();
  const dialog = page.getByRole('dialog', { name: 'Restart plugins on this hub?' });
  await expect(dialog).toContainText('remote hub');
  await expect(dialog).toContainText('integrated terminals');
  return dialog.getByRole('button', { name: 'Restart Plugins', exact: true });
}

test.describe('switchable reload plugin', () => {
  test.use({ appOptions: { isolated: true }, instanceOptions: { settings: { 'plugins.databases.enabled': true } } });
  test('a saved switch keeps serving through confirmation and an intervening change must be reviewed again', async ({
    app,
    instance,
    remoteClient,
  }) => {
    const home = remoteClient.desktop.home;
    const device = pluginCli(home.work, home.env());
    const workspace = pluginCli(instance.work, { HOME: instance.home, TMPDIR: join(instance.home, 'tmp') });
    const { src, zip } = nextProject(home.work, 'databases', { reload: true });
    device('pack', src, '--out', zip);
    workspace('update', zip, '--instance', instance.name);
    device('update', zip, '--instance', home.name);
    await expect.poll(async () => slot(await plugins(instance), 'databases').reload).toBe(true);
    const page = await openPluginSettings(app);
    await page.locator('[data-plugin="databases"] [role="switch"]').click();
    await expect(page).toContainText('still running');
    const confirm = await confirmation(app);
    const before = await plugins(instance);
    expect(slot(before, 'databases')).toMatchObject({ desired: false, applied: true, state: { kind: 'active' } });
    await instance.api('GET', '/api/p/databases/connections');
    await instance.api('PUT', '/api/backend/settings', { key: 'plugins.databases.enabled', value: true });
    await confirm.click();
    await expect(page.locator('[data-plugin-restart]')).toHaveCount(0);
    expect((await plugins(instance)).generation).toBe(before.generation);
    await page.locator('[data-plugin="databases"] [role="switch"]').click();
    await (await confirmation(app)).click();
    await expect.poll(async () => (await plugins(instance)).restart?.phase).toBe('finished');
    expect(slot(await plugins(instance), 'databases').state.kind).toBe('off');
    expect((await instance.fetch('GET', '/api/p/databases/connections')).status).toBe(404);

    await page.locator('[data-plugin="databases"] [role="switch"]').click();
    const enable = await confirmation(app);
    const pending = await plugins(instance);
    expect(slot(pending, 'databases')).toMatchObject({ desired: true, applied: false, state: { kind: 'off' } });
    expect((await instance.fetch('GET', '/api/p/databases/connections')).status).toBe(404);
    await enable.click();
    await expect.poll(async () => slot(await plugins(instance), 'databases').state.kind).toBe('active');
    await instance.api('GET', '/api/p/databases/connections');
    expect((await plugins(instance)).generation).toBe(pending.generation + 1);
  });
});

test.describe('always-on activation failure', () => {
  test.use({ instanceOptions: { executable: paths.pluginHub, args: ['--fail-first'], settings: { 'plugins.databases.enabled': true } } });
  test('interactive recovery keeps the hub, connected machine and ordinary terminal', async ({ app, instance, term }) => {
    await newTerminalTab(app);
    const address = await terminalOfPane(term, 1);
    await run(app, term, address, 'export RECOVERY=alive; echo "ready-$RECOVERY"', /ready-alive/);
    const before = await plugins(instance);
    expect(before.plugins.some((p) => p.reload && p.state.kind === 'failed')).toBe(true);
    let ended = false;
    const states: string[] = [];
    const pongs: number[] = [];
    const events = instance.openChannel('/ws', {
      open: () => events.send(JSON.stringify({ t: 'ping', rid: 1 })),
      message: (data) => {
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data);
        if (msg.t === 'pong') pongs.push(msg.rid);
        if (msg.t === 'machines') for (const m of msg.list) states.push(m.status);
        if (msg.t === 'machine') states.push(msg.state.status);
      },
      close: () => {
        ended = true;
      },
    });
    try {
      await expect.poll(() => pongs).toEqual([1]);
      const panel = await openPluginSettings(app);
      await (await confirmation(app)).click();
      await expect.poll(async () => (await plugins(instance)).restart?.phase).toBe('finished');
      const after = await plugins(instance);
      expect(after.bootId).toBe(before.bootId);
      expect(after.generation).toBe(before.generation + 1);
      expect(after.plugins.filter((p) => p.state.kind === 'failed')).toEqual([]);
      expect(slot(after, 'gui').state.kind).toBe('active');
      expect(after.hubRestartRequired).toBe(false);
      events.send(JSON.stringify({ t: 'ping', rid: 2 }));
      await expect.poll(() => pongs).toEqual([1, 2]);
      expect(ended).toBe(false);
      expect(states.length).toBeGreaterThanOrEqual(2);
      expect(new Set(states)).toEqual(new Set(['ready']));
      expect(slot(after, 'databases').state).not.toEqual(slot(before, 'databases').state);
      expect(slot(after, 'ai').state.kind).toBe('active');
      await expect(panel.locator('[data-plugin-restart]')).toHaveCount(0);
      const live = new TermClient(instance);
      try {
        expect((await live.live()).map((t) => t.address)).toContain(address);
        const tab = app.locator('.tab[data-tab-pane="' + address + '"]');
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await focusTerminal(app);
        await run(app, live, address, 'echo "restored-$RECOVERY"', /restored-alive/);
      } finally {
        live.close();
      }
    } finally {
      events.close();
    }
  });
});
