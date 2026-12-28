import { inDependencyOrder, type PackageSnapshot, type InstalledPackage } from '../../packages/hub-contract/src/plugins';
import { nextProject, pluginCli as cli } from '../harness/plugins';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, expect } from '../harness/fixtures';
import { paths, repoRoot } from '../harness/paths';
import { waitFor } from '../harness/wait';
import { mod, newTerminalTab, showPanel } from '../harness/ui';

test('an independently packed plugin updates in a live workbench and removes its ports, commands and routes', async ({ desktop }) => {
  const { win, home } = desktop;
  const pid = await desktop.hubPid();
  const src = join(home.work, 'welcome');
  const zip = join(home.work, 'welcome.zip');
  const command = cli(home.work, home.env());
  const change = (action: string, arg: string) => command(action, arg, '--instance', home.name);
  const request = (url: string) =>
    win.evaluate(async (u) => {
      const response = await fetch(u);
      return { status: response.status, value: await response.json().catch(() => null) };
    }, url);
  const option = win.getByRole('option', { name: /welcome · Say hello/ });
  const showCommand = async () => {
    await win.keyboard.press(`${mod}+Shift+p`);
    await win.getByRole('combobox', { name: /Type a command/ }).fill('welcome');
    await expect(option).toBeVisible();
  };

  command('init', src);
  command('pack', src, '--out', zip);
  const installed = change('install', zip);
  const welcome = (result: typeof installed) => result.plugins.find((p: { id: string }) => p.id === 'welcome');
  expect(installed.running).toBe(true);
  expect(welcome(installed)).toMatchObject({ version: '1.0.0', state: 'active' });
  expect(await request('/api/p/welcome/hello')).toMatchObject({ status: 200, value: { message: '👋' } });
  await expect.poll(() => request('/api/m/local/p/welcome/platform')).toMatchObject({ status: 200, value: { platform: process.platform } });
  await showCommand();
  await option.click();
  await expect(win.getByText('👋 welcome', { exact: true }).first()).toBeVisible();
  const shortcut = await win.evaluate(async () => {
    const keys = await (await fetch('/api/ui/keybindings')).json();
    return (
      await fetch('/api/ui/keybindings?expectedRevision=' + keys.revision, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([...keys.user, { key: 'ctrl+shift+y', command: 'welcome.greet', when: 'always' }]),
      })
    ).status;
  });
  expect(shortcut).toBe(200);
  await expect.poll(async () => (await desktop.processes()).some((p) => p.name === 'Extension Host' && p.type === 'Utility')).toBe(true);

  const file = join(src, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.version = '1.1.0';
  manifest.contributes.commands[0].title.en = 'welcome · Say hello again';
  writeFileSync(file, JSON.stringify(manifest));
  writeFileSync(join(src, 'extension/index.ts'), 'export const actions = { greet: (text) => text + " updated" };');
  command('pack', src, '--out', zip);
  await showCommand();
  await expect(option).toContainText('Y');
  expect(welcome(change('update', zip))).toMatchObject({ version: '1.1.0', state: 'active' });
  expect((await request('/api/ui/extensions/welcome/' + welcome(installed).digest + '/ui')).status).toBe(404);
  // The CLI acknowledges the hub commit. Wait for this window to adopt
  // the replacement before sending a shortcut intended for it.
  await expect(option).toContainText('Say hello again');
  await win.keyboard.press('Escape');
  await expect(option).toHaveCount(0);
  await win.keyboard.press('Control+Shift+y');
  await expect(win.getByText('👋 updated', { exact: true }).first()).toBeVisible();

  await showCommand();
  expect(welcome(change('uninstall', 'welcome'))).toBeUndefined();
  expect((await request('/api/p/welcome/hello')).status).toBe(404);
  await expect(option).toHaveCount(0);
  await win.keyboard.press('Escape');
  const rules = async () => {
    const { value } = await request('/api/ui/keybindings');
    return {
      bound: value.effective.mac.some((item: { command: string }) => item.command === 'welcome.greet'),
      retained: value.user.some((item: { command: string }) => item.command === 'welcome.greet'),
    };
  };
  expect(await rules()).toEqual({ bound: false, retained: true });
  change('install', zip);
  expect(await rules()).toEqual({ bound: true, retained: true });
  expect(await desktop.hubPid()).toBe(pid);
});

test.describe('workspace and device ownership', () => {
  test.use({ appOptions: { isolated: true } });

  test('a new panel can use host hooks, an unrequested SDK module and its own icons', async ({ desktop }) => {
    const { home, win } = desktop;
    const command = cli(home.work, home.env());
    const project = join(home.work, 'observatory');
    const zip = join(home.work, 'observatory.zip');
    mkdirSync(join(project, 'i18n'), { recursive: true });
    writeFileSync(
      join(project, 'manifest.json'),
      JSON.stringify({
        id: 'observatory',
        api: 'workbench',
        version: '1.0.0',
        engines: { host: '^1' },
        panel: 'Telescope',
        entrypoints: { ui: 'index.tsx' },
      }),
    );
    writeFileSync(
      join(project, 'i18n/en.ts'),
      "export const en = { 'observatory.title': 'Observatory', 'observatory.description': 'View signals' };",
    );
    writeFileSync(
      join(project, 'i18n/zh-CN.ts'),
      "export const zhCN = { 'observatory.title': '观测站', 'observatory.description': '查看信号' };",
    );
    writeFileSync(
      join(project, 'index.tsx'),
      `import { useState } from 'react';
       import { SatelliteDish as Dish } from 'lucide-react';
       import { Badge } from '@workspace/ui/Badge';
       import { formatShellMessage } from '@workspace/desktop-contract/shell';
       export const loadPanel = async () => function Signals() {
         const [label] = useState(() => formatShellMessage('Signal {number}', { number: 42 }));
         return <Badge><Dish aria-label={label}/>{label}</Badge>;
       };`,
    );
    command('pack', project, '--out', zip);
    command('install', zip, '--instance', home.name);
    const button = win.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Observatory' });
    await expect(button.locator('svg')).toBeVisible();
    const panel = await showPanel(win, 'Observatory');
    await expect(panel.getByLabel('Signal 42')).toBeVisible();
    command('uninstall', 'observatory', '--instance', home.name);
    await expect(button).toHaveCount(0);
  });

  test('shipped projects build outside the repository and replace, remove and reinstall their running views', async ({ desktop }) => {
    test.slow();
    const { home, win } = desktop;
    const pid = await desktop.hubPid();
    const command = cli(home.work, home.env());
    const change = (...args: string[]) => command(...args, '--instance', home.name).plugins as InstalledPackage[];
    const shipped = change('list');
    const installOrder = inDependencyOrder(shipped, (p) => Object.keys(p.dependencies ?? {}), true);
    const root = join(repoRoot, 'plugins');
    const projects = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(root, d.name))
      .filter((dir) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).defaultInstall === true);
    expect(shipped.map((p) => p.id)).toEqual(projects.map((file) => basename(file)).sort());
    const releases = new Map<string, string>();
    const panels: string[] = [];
    const loadPanels = async () => {
      // Panel-only packages install their CSS on the first open.
      for (const title of panels) await showPanel(win, title);
    };
    const readViews = () =>
      win.evaluate(
        (ids) => {
          const css = getComputedStyle(document.documentElement);
          return ids.filter((id) => css.getPropertyValue('--release-' + id).trim() === 'updated');
        },
        shipped.map((p) => p.id),
      );

    for (const { id, digest } of shipped) {
      expect(command('export', id, '--out', join(home.work, id + '-original.zip')).sha256).toBe(digest);
      const { src, manifest, zip } = nextProject(home.work, id, { compatible: true });
      // A style supplied by the independent developer is observable for
      // panels, settings-only installers and resident services alike.
      writeFileSync(join(src, 'ui/release.css'), ':root{--release-' + id + ':updated}');
      appendFileSync(join(src, manifest.entrypoints.ui), "\nimport './release.css';\n");
      const { sha256 } = command('pack', src, '--out', zip);
      const row = change('update', zip).find((p) => p.id === id);
      expect(row).toMatchObject({ id, version: manifest.version, digest: sha256 });
      expect(['active', 'off']).toContain(row?.state);
      if (manifest.panel) {
        expect(row?.title?.en).toBeTruthy();
        panels.push(row!.title!.en);
      }
      releases.set(id, zip);
    }
    const ids = [...releases.keys()];
    await loadPanels();
    await expect.poll(readViews).toEqual(ids);
    await newTerminalTab(win);
    const note = join(home.work, 'note.txt');
    writeFileSync(note, 'private preview');
    await win.evaluate(
      ({ slug, path }) => {
        const { actions } = (window as unknown as Record<string, { actions: { openPreview(m: string, path: string): Promise<void> } }>)[
          '__' + slug
        ];
        return actions.openPreview('local', path);
      },
      { slug: paths.slug, path: note },
    );
    const preview = win.locator('.preview-body .text-preview');
    await expect(preview).toContainText('private preview');
    const monitor = await showPanel(win, 'Task Manager');
    await expect(monitor.locator('[data-pid]').first()).toBeVisible();
    for (const { id } of [...installOrder].reverse()) change('uninstall', id);
    await expect.poll(readViews).toEqual([]);
    expect(change('list')).toEqual([]);
    await expect(preview).toHaveCount(0);
    await expect(win.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Task Manager' })).toHaveCount(0);
    for (const { id } of installOrder) change('install', releases.get(id)!);
    await loadPanels();
    await expect.poll(readViews).toEqual(ids);
    await expect(preview).toContainText('private preview');
    await showPanel(win, 'Search');
    await win.locator('.sidebar-head button').last().click();
    await win.locator('.settings-nav button[data-page="performance"]').click();
    await expect(win.locator('[data-perf-usage]')).toBeVisible();
    expect(await desktop.hubPid()).toBe(pid);
  });

  test('a device command runs without a workspace or UI entry and releases its utility process on removal', async ({ desktop }) => {
    const { win, home } = desktop;
    const command = cli(home.work, home.env());
    const project = join(home.work, 'localhello');
    const zip = join(home.work, 'localhello.zip');
    const host = async () => (await desktop.processes()).find((p) => p.name === 'Extension Host' && p.type === 'Utility')?.pid;
    mkdirSync(project);
    writeFileSync(
      join(project, 'manifest.json'),
      JSON.stringify({
        id: 'localhello',
        version: '1.0.0',
        engines: { host: '^1' },
        entrypoints: { extension: 'local.ts' },
        contributes: { commands: [{ id: 'localhello.greet', title: { en: 'Say hello locally' } }] },
      }),
    );
    writeFileSync(
      join(project, 'local.ts'),
      `export const actions = { "localhello.greet": (_, ctx) => {
        const {state}=ctx.storage;
        const n=(state.get("runs")??0)+1;
        state.set("runs",n);
        return ctx.showInformationMessage("Hello from the device "+n);
      }};`,
    );
    command('pack', project, '--out', zip);
    for (const count of [1, 2]) {
      command('install', zip, '--instance', home.name);
      await win.keyboard.press(`${mod}+Shift+p`);
      await win.getByRole('combobox', { name: /Type a command/ }).fill('Say hello locally');
      await win.getByRole('option', { name: /Say hello locally/ }).click();
      await expect(win.getByText('Hello from the device ' + count, { exact: true }).first()).toBeVisible();
      await expect.poll(host).toBeGreaterThan(0);
      command('uninstall', 'localhello', '--instance', home.name);
      await expect.poll(host).toBeUndefined();
    }
  });

  test('a paired workspace cannot install client code and local approvals never return scripts over hublink', async ({
    instance,
    remoteClient,
    app,
  }) => {
    const local = remoteClient.desktop.home;
    const source = join(local.work, 'pairedhello');
    const zip = join(local.work, 'pairedhello.zip');
    const device = cli(local.work, local.env());
    const workspace = cli(instance.work, { ...local.env(), HOME: instance.home, TMPDIR: join(instance.home, 'tmp') });
    device('init', source);
    const { sha256 } = device('pack', source, '--out', zip);
    const path = (digest: string) => '/api/ui/extensions/pairedhello/' + digest + '/ui';
    const status = (digest = sha256) => app.evaluate(async (url) => (await fetch(url)).status, path(digest));
    expect(
      workspace('install', zip, '--instance', instance.name).plugins.find((p: { id: string }) => p.id === 'pairedhello'),
    ).toMatchObject({ state: 'active' });
    expect((await instance.fetch('GET', path(sha256))).status).toBe(404);
    expect(await status()).toBe(404);
    await app.keyboard.press(`${mod}+Shift+p`);
    await app.getByRole('combobox', { name: /Type a command/ }).fill('pairedhello');
    const greet = app.getByRole('option', { name: /pairedhello · Say hello/ });
    await expect(greet).toHaveCount(0);

    device('install', zip, '--instance', local.name);
    expect(await status()).toBe(200);
    await greet.click();
    await expect(app.getByText('👋 pairedhello', { exact: true }).first()).toBeVisible();
    await app.keyboard.press(`${mod}+Shift+p`);
    await app.getByRole('combobox', { name: /Type a command/ }).fill('pairedhello');
    await expect(greet).toBeVisible();
    const file = join(source, 'manifest.json');
    const release = JSON.parse(readFileSync(file, 'utf8'));
    release.version = '1.1.0';
    writeFileSync(file, JSON.stringify(release));
    const next = device('pack', source, '--out', zip).sha256;
    workspace('update', zip, '--instance', instance.name);
    await expect(greet).toHaveCount(0);
    expect(await status()).toBe(200);
    expect(await status(next)).toBe(404);
    device('update', zip, '--instance', local.name);
    await expect(greet).toBeVisible();
    expect(await status()).toBe(404);
    workspace('uninstall', 'pairedhello', '--instance', instance.name);
    await expect(greet).toHaveCount(0);
    expect(await status(next)).toBe(200);
    device('uninstall', 'pairedhello', '--instance', local.name);
    expect(await status(next)).toBe(404);
  });
});

test('one Hub install synchronizes machine-only code to SSH nodes and withdraws superseded releases', async ({ instance, sshd }) => {
  const cliHere = cli(instance.work, { HOME: instance.home, TMPDIR: join(instance.home, 'tmp') });
  const src = join(instance.work, 'sshhello');
  const file = join(instance.work, 'sshhello.zip');
  cliHere('init', src);
  const first = cliHere('pack', src, '--out', file);
  cliHere('install', file, '--instance', instance.name);

  await instance.api('POST', '/api/machines', { target: sshd.alias, label: '' });
  const machine = await waitFor(async () => (await instance.machines()).find((m) => m.id !== 'local' && m.status === 'ready') ?? null, {
    what: 'the SSH node',
    timeout: 60_000,
  });
  const inventory = async () => (await instance.api<PackageSnapshot>('GET', '/api/plugins/packages')).nodes;
  const selection = async () =>
    (await inventory()).map((node) => {
      if (node.status !== 'synced') return node.status;
      return node.installed.find((entry) => entry.id === 'sshhello')?.digest ?? null;
    });
  await expect.poll(selection).toEqual([first.sha256, first.sha256]);
  const platform = async () => {
    const reply = await instance.fetch('GET', `/api/m/${machine.id}/p/sshhello/platform`);
    return { status: reply.status, value: await reply.json() };
  };
  const copies = async () =>
    // A release held by a draining node has an empty lock file beside its code.
    (
      await sshd.user(
        `find .${paths.slug}-${instance.name}/hosts -type f -path '*/node-plugins/*/sshhello/*' ! \\( -name .lease -size 0 \\)`,
      )
    )
      .trim()
      .split('\n')
      .filter(Boolean);
  await expect.poll(copies).toHaveLength(1);
  const list = async () =>
    (await sshd.user(`find .${paths.slug}-${instance.name}/hosts -type f -path '*/node-plugins/*/machine.mjs'`))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((file) => file.split('/').at(-4))
      .sort();
  const baseline = ['latex', 'monitor', 'search', 'sshhello', 'statistics'];
  expect(await list()).toEqual(baseline);
  await instance.api('PUT', '/api/backend/settings', { key: 'plugins.databases.enabled', value: true });
  await expect.poll(list).toEqual(['databases', ...baseline]);
  await instance.api('PUT', '/api/backend/settings', { key: 'plugins.databases.enabled', value: false });
  await expect.poll(list).toEqual(baseline);
  const api = '/api/m/' + machine.id + '/p/';
  expect(await instance.api('GET', api + 'monitor/metrics?summary=1')).toMatchObject({ os: 'linux' });
  await sshd.user('mkdir -p package-search && echo zip-search-fixture > package-search/example.txt');
  expect(await instance.api('POST', api + 'search/search', { dir: '~/package-search', query: 'zip-search-fixture' })).toMatchObject({
    matchCount: 1,
  });
  const original = (await copies())[0]!;
  expect(original).toMatch(/\/sshhello\/1\.0\.0\/[a-f0-9]{64}\/machine\.mjs$/);
  expect(await platform()).toMatchObject({ status: 200, value: { platform: 'linux' } });
  const manifest = join(src, 'manifest.json');
  const next = JSON.parse(readFileSync(manifest, 'utf8'));
  next.version = '1.1.0';
  writeFileSync(manifest, JSON.stringify(next));
  writeFileSync(join(src, 'machine/index.ts'), 'export const actions = { platform: () => ({ changed: true }) };');
  const upgraded = cliHere('pack', src, '--out', file);
  cliHere('update', file, '--instance', instance.name);
  expect(await platform()).toEqual({ status: 200, value: { changed: true } });
  expect(await copies()).toHaveLength(1);
  expect((await copies())[0]).toContain('/sshhello/1.1.0/');
  await expect.poll(selection).toEqual([upgraded.sha256, upgraded.sha256]);
  const enabled = (after: boolean) => instance.api('PUT', '/api/m/' + machine.id + '/enabled', { before: !after, after });
  await enabled(false);
  await expect.poll(selection).toContain('disabled');
  cliHere('uninstall', 'sshhello', '--instance', instance.name);
  await expect.poll(selection).toContain(null);
  await enabled(true);
  await expect.poll(selection, { timeout: 60_000 }).toEqual([null, null]);
  await expect.poll(copies).toEqual([]);
  expect((await platform()).status).toBe(404);
});
