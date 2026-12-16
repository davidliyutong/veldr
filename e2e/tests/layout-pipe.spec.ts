import { spawnSync } from 'node:child_process';
import { openSync, constants, writeSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { layoutClient, locateView, locatePanel } from '../../scripts/layout-client';
import { createInterface } from 'node:readline';
import { Desktop, desktopUnavailable } from '../harness/desktop';
import { Instance } from '../harness/instance';
import { ALIAS, SSHMachine, sshUnavailable } from '../harness/sshd';
import { TestHome } from '../harness/home';
import { expect, test } from '../harness/fixtures';
import { newTerminalTab, showPanel } from '../harness/ui';
import { waitFor } from '../harness/wait';
import { desktopLayoutOperations } from '../../packages/desktop-contract/src/contract/inspectionRpc';
import type { InspectionResult } from '../../packages/desktop-contract/src/contract/inspection';

// The real launcher pipes and preload, with an isolated native dialog answer.
// The production unattended-dialog switch must not decide this grant.
test('layout inspection is off on a normal launch', async ({ desktop }) => {
  await desktop.localReady();
  await expect(desktop.win.getByTestId('layout-notice')).toHaveCount(0);
  const offer = await desktop.win.evaluate(() =>
    (window as unknown as { desktopShell: { inspection: { offer(): Promise<boolean> } } }).desktopShell.inspection.offer(),
  );
  expect(offer).toBe(false);
});

for (const scenario of ['stdio', 'mcp', 'sdk', 'denied', 'capture', 'machine'] as const)
  test('local layout inspection enforces the native grant with ' + scenario, async ({}, info) => {
    const mode = scenario === 'mcp' ? 'mcp' : 'stdio';
    const machine = scenario === 'machine';
    const shareActivity = scenario === 'sdk' || scenario === 'mcp';
    const why = desktopUnavailable() ?? (machine ? sshUnavailable() : undefined);
    let ssh: SSHMachine | undefined;

    info.skip(!!why || process.platform === 'win32', why ?? 'POSIX input fixture');
    const home = new TestHome({ 'appearance.language': 'en' });
    let desktop: Desktop | undefined;
    let input: number | undefined;
    try {
      const fifo = join(home.dir, 'layout-input');
      expect(spawnSync('mkfifo', ['-m', '600', fifo]).status).toBe(0);
      input = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      const d = (desktop = await Desktop.launch({
        home,
        layoutPipe: mode,
        layoutCapture: scenario === 'capture',
        layoutSidebar: scenario === 'mcp',
        layoutActivity: shareActivity || scenario === 'stdio',
        layoutPlugins: scenario === 'mcp' || machine,
        layoutPluginSwitch: machine ? 'gui:machine:inherit' : scenario === 'mcp' ? 'whiteboard:off' : undefined,
      }));
      const lines: string[] = [];
      createInterface({ input: d.app.process().stdout! }).on('line', (line) => {
        if (line.startsWith('{')) lines.push(line);
      });
      let serial = 0;
      async function send(payload: unknown) {
        writeSync(input!, JSON.stringify(payload) + '\n');
        const line = await waitFor(async () => lines.shift(), { what: 'layout pipe reply', timeout: 5000 });
        return JSON.parse(line);
      }
      async function request(op: string, args: Record<string, unknown> = {}): Promise<InspectionResult> {
        if (mode === 'stdio') return send({ op, ...args });
        const r = await send({
          jsonrpc: '2.0',
          id: ++serial,
          method: 'tools/call',
          params: {
            name: desktopLayoutOperations.find((tool) => tool.op === op)?.name,
            arguments: args,
          },
        });
        return JSON.parse(r.result.content[0].text);
      }
      await d.localReady();
      if (machine) {
        ssh = await SSHMachine.start({ home: home.dir, name: home.name, bin: home.bin });
        const added = await d.api<{ id: string }>('POST', '/api/machines', { target: ALIAS, label: '' });
        const remoteId = added.id;
        await d.api('PUT', '/api/backend/settings/machine', {
          key: 'gui.enabled',
          machine: remoteId,
          expected: null,
          inherited: true,
          value: false,
        });
        const box = d.win.locator('.machine').filter({ has: d.win.locator('.machine-label', { hasText: ALIAS }) });
        const body = box.locator('.machine-body');
        await body.getByRole('treeitem', { name: 'Show its terminals' }).click({ timeout: 45000 });
        await expect(body.locator('.ws-item.selected')).toBeVisible({ timeout: 30000 });
      }
      const bar = d.win.getByTestId('layout-notice');
      // Core startup precedes the renderer's synchronized first workspace.
      await expect(bar).toBeVisible();
      if (scenario !== 'denied') {
        await newTerminalTab(d.win);
        await expect(bar).toBeVisible();
      }
      if (scenario === 'sdk' || scenario === 'mcp') await showPanel(d.win, 'Explorer');
      if (mode === 'mcp') {
        await d.win
          .getByRole('navigation', { name: 'Panels' })
          .getByRole('button', { name: 'Explorer', exact: true })
          .click({ button: 'right' });
        await d.win.getByRole('menuitem', { name: 'Move to Bottom' }).click();
        await expect(d.win.locator('section.dock[data-panel="files"]')).toBeVisible();
        const hello = await send({ jsonrpc: '2.0', id: ++serial, method: 'initialize' });
        expect(hello.result.capabilities).toEqual({ tools: {} });
        const tools = await send({ jsonrpc: '2.0', id: ++serial, method: 'tools/list' });
        expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual([
          'list_windows',
          'read_layout',
          'sample_frame_timing',
          'window_capabilities',
          'show_sidebar',
          'read_pane_activity',
          'list_plugins',
          'apply_plugin_switch',
        ]);
      }
      expect(await request('window.list')).toEqual({ ok: false, error: 'forbidden' });
      await d.app.evaluate(({ dialog, BrowserWindow }, choice) => {
        // Simulate foreground focus without showing a test window on macOS.
        if (choice === 'capture' || choice === 'mcp' || choice === 'machine')
          for (const w of BrowserWindow.getAllWindows()) {
            w.isFocused = () => true;
            w.webContents.isFocused = () => true;
          }
        dialog.showMessageBox = (async (...args: unknown[]) => {
          const opts = args.at(-1) as {
            defaultId: number;
            cancelId: number;
            buttons: string[];
            signal: AbortSignal;
            checkboxLabel?: string;
            checkboxChecked: boolean;
          };
          return {
            response:
              opts.signal?.aborted === false &&
              choice !== 'denied' &&
              opts.defaultId === 1 &&
              opts.cancelId === 1 &&
              (opts.buttons[0] === 'Allow for 60 seconds' ||
                ((choice === 'mcp' || choice === 'sdk') && opts.buttons[0] === 'Share pane activity') ||
                ((choice === 'mcp' || choice === 'machine') &&
                  ['Show sidebar once', 'Share plugin status', 'Allow one change'].includes(opts.buttons[0])) ||
                (choice === 'capture' && opts.buttons[0] === 'Share one screenshot'))
                ? 0
                : 1,
            checkboxChecked: choice !== 'stdio' && !!opts.checkboxLabel?.includes('frame intervals') && opts.checkboxChecked === false,
          };
        }) as typeof dialog.showMessageBox;
      }, scenario);
      await bar.getByRole('button', { name: 'Review request' }).click();
      if (scenario === 'denied') {
        await expect(bar).toHaveCount(0);
        expect(await request('window.list')).toEqual({ ok: false, error: 'unavailable' });
        return;
      }
      const stop = bar.getByRole('button', { name: 'Stop sharing' });
      await expect(bar).toContainText('Sharing this workspace');
      expect(await request('window.list', { machine: 'local' })).toEqual({ ok: false, error: 'invalid_request' });
      const current = async () => {
        const listed = await request('window.list');
        if (!listed.ok || !('windows' in listed)) throw new Error('layout not available: ' + JSON.stringify(listed));
        const target = listed.windows[0]!;
        return { target, reply: await request('layout.read', target) };
      };
      if (machine) {
        const cdp = await d.win.context().newCDPSession(d.win);
        try {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
          await stop.focus();
          const before = await current();
          const gui = { id: 'gui', inherited: true };
          expect(await request('plugins.list', before.target)).toMatchObject({
            plugins: expect.arrayContaining([expect.objectContaining({ ...gui, override: false, enabled: false })]),
          });
          expect(await request('plugins.apply', before.target)).toEqual({
            ok: true,
            target: before.target,
            pluginSwitch: { id: 'gui', scope: 'machine', enabled: null },
          });
          const after = await current();
          expect(await request('plugins.list', after.target)).toMatchObject({
            plugins: expect.arrayContaining([expect.objectContaining({ ...gui, override: null, enabled: true })]),
          });
          expect(await request('plugins.apply', after.target)).toEqual({ ok: false, error: 'forbidden' });
          const state = await d.api<{ values: Record<string, { value: boolean; machines?: Record<string, boolean> }> }>(
            'GET',
            '/api/backend/settings',
          );
          const row = state.values['gui.enabled']!;
          expect(row.value).toBe(true);
          expect(row.machines ?? {}).toEqual({});
        } finally {
          await cdp.detach();
        }
        return;
      }
      const first = await current();
      if (scenario === 'sdk' || scenario === 'mcp') {
        const bottom = scenario === 'mcp';
        const panel = d.win.locator((bottom ? 'section.dock' : 'aside.panel') + '[data-panel="files"]');
        const bounds = await panel.boundingBox();
        if (!bounds) throw Error('missing explorer panel');
        const rect = Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key, Math.round(value)]));
        if (!first.reply.ok || !('layout' in first.reply)) throw Error('missing layout');
        expect(locatePanel(first.reply, { id: 'files' })).toMatchObject({
          status: 'found',
          target: first.target,
          selected: bottom ? 'bottom' : 'right',
          rect,
        });
      }
      if (scenario === 'mcp')
        expect(await request('plugins.list', first.target)).toMatchObject({
          ok: true,
          target: first.target,
          plugins: expect.arrayContaining([expect.objectContaining({ id: 'files', enabled: true })]),
        });
      else expect(await request('plugins.list', first.target)).toEqual({ ok: false, error: 'forbidden' });
      const activity = { ok: true, target: first.target, activity: [{ index: 0, kind: 'terminal', status: 'live' }] };
      if (scenario === 'mcp') expect(await request('panes.activity', first.target)).toEqual(activity);
      else if (!shareActivity) expect(await request('panes.activity', first.target)).toEqual({ ok: false, error: 'forbidden' });
      const capabilities = {
        ...(shareActivity ? { 'panes.activity': true } : {}),
        ...(scenario === 'mcp' ? { 'plugins.list': true } : {}),
        'layout.read': true,
        'window.capture': scenario === 'capture',
        'performance.sample': scenario !== 'stdio',
      };
      const available = await request('window.capabilities', first.target);
      expect(available).toMatchObject({ ok: true, target: first.target, capabilities });
      if (!shareActivity && available.ok && 'capabilities' in available)
        expect(available.capabilities).not.toHaveProperty(['panes.activity']);
      if (scenario !== 'mcp') expect(await request('sidebar.show', first.target)).toEqual({ ok: false, error: 'forbidden' });
      expect(first.reply).toMatchObject({ ok: true, layout: { panes: [{ role: 'terminal', focused: true }] } });
      expect(JSON.stringify(first.reply)).not.toMatch(/activity|cwd|title|\/Users|token|path":/i);
      if (scenario === 'stdio') {
        expect(await request('performance.sample', first.target)).toEqual({ ok: false, error: 'forbidden' });
      } else {
        await expect(bar).toContainText('frame timing');
        expect(await request('performance.sample', first.target)).toMatchObject({
          ok: true,
          target: first.target,
          timing: { intervals: 12 },
        });
      }
      if (scenario === 'capture') {
        await expect(bar).toContainText('One screenshot was authorized');
        await d.win.evaluate(async () => {
          const el = document.createElement('div');
          el.style.cssText = 'position:fixed;left:0;top:0;width:120px;height:60px;background:red;z-index:9999';
          el.textContent = 'API_KEY=example';
          const ordinary = el.cloneNode() as HTMLElement;
          ordinary.style.left = '180px';
          ordinary.textContent = 'host:/tmp/project';
          document.body.append(el, ordinary);
          await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        });
        const snap = await send({ op: 'window.capture', ...first.target });
        expect(snap.ok, snap.error).toBe(true);
        expect(snap.image.mimeType).toBe('image/png');
        const masked = await d.win.evaluate(async (data: string) => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + data;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = innerWidth;
          canvas.height = innerHeight;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0, innerWidth, innerHeight);
          return [20, 200].map((x) => Array.from(ctx.getImageData(x, 40, 1, 1).data));
        }, snap.image.data);
        await info.attach('masked-window', { body: Buffer.from(snap.image.data, 'base64'), contentType: 'image/png' });
        expect(masked).toEqual([
          [255, 255, 255, 255],
          [255, 0, 0, 255],
        ]);
        expect(await request('window.capabilities', first.target)).toEqual({
          ok: true,
          target: first.target,
          capabilities: { ...capabilities, 'window.capture': false },
        });
        expect(await request('window.capture', first.target)).toEqual({ ok: false, error: 'forbidden' });
        return;
      }
      if (scenario === 'sdk') {
        const writer = new Writable({
          write(chunk, _encoding, done) {
            writeSync(input!, chunk);
            done();
          },
        });
        const sdk = layoutClient(d.app.process().stdout!, writer);
        try {
          const list = await sdk.list();
          if (!list.ok || !('windows' in list)) throw Error('missing SDK window');
          expect(await sdk.capabilities(list.windows[0]!)).toMatchObject({ ok: true, capabilities });
          const value = await sdk.read(list.windows[0]!);
          expect(value).toEqual(first.reply);
          const statuses = await sdk.readPaneActivity(list.windows[0]!);
          expect(statuses).toEqual(activity);
          const sample = await sdk.sample(list.windows[0]!);
          expect(sample).toMatchObject({ ok: true, timing: { intervals: 12 } });
          await bar.getByRole('button', { name: 'View shared data' }).click();
          const dialog = d.win.getByRole('dialog', { name: 'Current layout snapshot' });
          const preview = JSON.parse(await dialog.locator('pre').innerText());
          expect(preview.lastActivity).toEqual(statuses);
          expect(preview.lastSample).toEqual(sample);
          if (!value.ok) throw Error(value.error);
          expect(preview.lastLayout).toEqual(value);
          expect(preview.snapshot.layout).toEqual({ ...value.layout, keyboardFocus: null });
          await d.win.keyboard.press('Escape');
          await expect(dialog).toHaveCount(0);
          await d.win.locator('aside.panel[data-panel="files"]').getByRole('button', { name: 'Open in Pane' }).click();
          await expect(d.win.locator('.pane').getByRole('tree', { name: 'Explorer' })).toBeVisible();
          const listing = await sdk.list();
          if (!listing.ok) throw Error(listing.error);
          expect(await sdk.readPaneActivity(value.target)).toEqual({ ok: false, error: 'stale_target' });
          expect(await sdk.read(value.target)).toEqual({ ok: false, error: 'stale_target' });
          const opened = await sdk.read(listing.windows[0]!);
          if (!opened.ok) throw Error(opened.error);
          const pane = d.win.locator('.pane[data-pane]').filter({ has: d.win.getByRole('tree', { name: 'Explorer' }) });
          const bounds = await pane.boundingBox();
          if (!bounds) throw Error('missing explorer pane');
          expect(locateView(opened, { plugin: 'files', kind: 'panel', panel: 'files' })).toMatchObject({
            status: 'found',
            target: opened.target,
            rect: Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key, Math.round(value)])),
          });
          await d.win.locator('.sidebar-head [data-head-action="workspace.new"]').click();
          const create = d.win.getByRole('dialog', { name: /^New workspace/ });
          await create.getByRole('button', { name: 'Create', exact: true }).click();
          await expect(create).toHaveCount(0);
          await expect(bar).toHaveCount(0);
          expect(await sdk.list()).toEqual({ ok: false, error: 'unavailable' });
        } catch (error) {
          const audit = await d.win
            .evaluate(async () => {
              const shell = (
                window as unknown as { desktopShell: { diagnostics: { list(): Promise<{ channel: string; message: string }[]> } } }
              ).desktopShell;
              return (await shell.diagnostics.list()).filter((row) => row.channel === 'shell:layout').map((row) => row.message);
            })
            .catch(() => []);
          await info.attach('layout-dispatch', {
            contentType: 'application/json',
            body: JSON.stringify({ audit, reason: sdk.closeReason() ?? null }),
          });
          throw error;
        } finally {
          sdk.close();
          writer.destroy();
        }
        return;
      }
      if (mode === 'mcp') {
        // The app stays hidden on macOS. Emulate only the foreground
        // document and move real DOM focus between the dock and the notice.
        const cdp = await d.win.context().newCDPSession(d.win);
        try {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
          if (await d.win.locator('aside.sidebar').isVisible()) await d.win.locator('[data-sidebar-toggle]').click();
          await expect(d.win.locator('aside.sidebar')).toHaveCount(0);
          const dock = d.win.locator('section.dock[data-panel="files"]');
          await dock.locator('button:visible:enabled').first().focus();
          expect(await dock.evaluate((el) => document.hasFocus() && el.contains(document.activeElement))).toBe(true);
          const atDock = await current();
          expect(atDock.reply).toMatchObject({ ok: true, layout: { keyboardFocus: { panel: 'files' }, panes: [{ focused: true }] } });
          await stop.focus();
          expect(await request('layout.read', atDock.target)).toEqual({ ok: false, error: 'stale_target' });
          expect(await request('sidebar.show', atDock.target)).toEqual({ ok: false, error: 'stale_target' });
          const hidden = await current();
          expect(hidden.reply).toMatchObject({ ok: true, layout: { keyboardFocus: null, sidebarOpen: false } });
          expect(await request('window.capabilities', hidden.target)).toEqual({
            ok: true,
            target: hidden.target,
            capabilities: { ...capabilities, 'sidebar.show': true, 'plugins.apply': true },
          });
          expect(await request('sidebar.show', hidden.target)).toEqual({
            ok: true,
            target: hidden.target,
            sidebar: { open: true, changed: true },
          });
          await expect(d.win.locator('aside.sidebar')).toBeVisible();
          const shown = await current();
          expect(shown.reply).toMatchObject({ layout: { sidebarOpen: true } });
          expect(await request('window.capabilities', shown.target)).toEqual({
            ok: true,
            target: shown.target,
            capabilities: { ...capabilities, 'sidebar.show': false, 'plugins.apply': true },
          });
          expect(await request('sidebar.show', shown.target)).toEqual({ ok: false, error: 'forbidden' });
          expect(await request('plugins.apply', atDock.target)).toEqual({ ok: false, error: 'stale_target' });
          expect(await request('plugins.apply', shown.target)).toEqual({
            ok: true,
            target: shown.target,
            pluginSwitch: { id: 'whiteboard', enabled: false },
          });
          expect(await d.api('GET', '/api/settings')).toMatchObject({
            values: { 'plugins.whiteboard.enabled': { value: false, source: 'global' } },
          });
          const switched = await current();
          expect(await request('plugins.apply', switched.target)).toEqual({ ok: false, error: 'forbidden' });
          expect(await request('plugins.list', switched.target)).toMatchObject({
            plugins: expect.arrayContaining([expect.objectContaining({ id: 'whiteboard', enabled: false })]),
          });
        } finally {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
          await cdp.detach();
        }
      }
      await newTerminalTab(d.win);
      expect(await request('layout.read', first.target)).toEqual({ ok: false, error: 'stale_target' });
      expect((await current()).reply.ok).toBe(true);
      if (mode === 'stdio') {
        // Leave the tab's tooltip before checking the notice itself.
        await d.win.mouse.move(300, 350);
        await expect(d.win.locator('.ui-tooltip')).toHaveCount(0);
        await bar.screenshot({ path: info.outputPath('sharing.png') });
        if (await d.win.locator('aside.sidebar').isVisible()) await d.win.locator('[data-sidebar-toggle]').click();
        const cdp = await d.win.context().newCDPSession(d.win);
        try {
          const beforeResize = await current();
          await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
          await expect.poll(() => d.win.evaluate(() => window.innerWidth)).toBe(390);
          expect(await request('layout.read', beforeResize.target)).toEqual({ ok: false, error: 'stale_target' });
          await expect(stop).toBeVisible();
          await expect(stop).toBeInViewport({ ratio: 0.98 });
          await d.win.mouse.move(200, 350);
          await expect(d.win.locator('.ui-tooltip')).toHaveCount(0);
          await bar.screenshot({ path: info.outputPath('narrow-sharing.png') });
          await stop.click();
        } finally {
          await cdp.send('Emulation.clearDeviceMetricsOverride');
          await cdp.detach();
        }
      } else await d.win.reload();
      await expect(bar).toHaveCount(0);
      expect(await request('window.list')).toEqual({ ok: false, error: 'unavailable' });
    } finally {
      if (input !== undefined) closeSync(input);
      try {
        if (desktop) await desktop.close();
        else await home.remove();
      } finally {
        await ssh?.remove();
      }
    }
  });

for (const scenario of ['switch', 'second', 'revoked'] as const) {
  test('paired layout stops after ' + scenario + ' and does not select an identically named local machine', async ({ instance }, info) => {
    const why = desktopUnavailable();
    info.skip(!!why || process.platform === 'win32', why ?? 'POSIX input fixture');
    const home = new TestHome({ 'appearance.language': 'en' });
    let desktop: Desktop | undefined;
    let input: number | undefined;
    let writer: Writable | undefined;
    let client: ReturnType<typeof layoutClient> | undefined;
    let other: Instance | undefined;
    try {
      const fifo = join(home.dir, 'layout-input');
      expect(spawnSync('mkfifo', ['-m', '600', fifo]).status).toBe(0);
      input = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      const capture = scenario === 'revoked';
      const d = (desktop = await Desktop.launch({
        home,
        layoutPipe: 'stdio',
        layoutPaired: true,
        layoutActivity: true,
        layoutCapture: capture,
      }));
      await d.localReady();
      await newTerminalTab(d.win);
      await expect(d.win.getByTestId('layout-notice')).toHaveCount(0);
      writer = new Writable({
        write(bytes, _enc, done) {
          writeSync(input!, bytes);
          done();
        },
      });
      const sdk = (client = layoutClient(d.app.process().stdout!, writer));
      expect(await sdk.list()).toEqual({ ok: false, error: 'forbidden' });
      const another = scenario === 'second' ? await d.pairRemote((other = await Instance.start()), { name: 'Same' }) : undefined;
      const remote = await d.connectRemote(instance, { name: 'Same' });
      const bar = d.win.getByTestId('layout-notice');
      await expect(bar).toBeVisible();
      await newTerminalTab(d.win);
      await expect(bar).toBeVisible();
      await newTerminalTab(d.win);
      await expect(bar).toBeVisible();
      await d.app.evaluate(
        ({ dialog, BrowserWindow }, { hubId, capture }) => {
          if (capture)
            for (const win of BrowserWindow.getAllWindows()) {
              win.isFocused = () => true;
              win.webContents.isFocused = () => true;
            }
          dialog.showMessageBox = (async (...args: unknown[]) => {
            const opts = args.at(-1) as { defaultId: number; cancelId: number; detail: string };
            const correct =
              opts.detail.includes(hubId) && opts.detail.includes('Machine local') && opts.cancelId === 1 && opts.defaultId === 1;
            return { response: correct ? 0 : 1, checkboxChecked: true };
          }) as typeof dialog.showMessageBox;
        },
        { hubId: remote.hubId, capture },
      );
      await bar.getByRole('button', { name: 'Review request' }).click();
      await expect(bar).toContainText('Sharing this workspace');
      const list = await sdk.list();
      if (!list.ok || !('windows' in list)) throw Error('paired inspection not available');
      const target = list.windows[0]!;
      expect(await sdk.readPaneActivity(target)).toEqual({ ok: false, error: 'forbidden' });
      expect(await sdk.capabilities(target)).toEqual({
        ok: true,
        target,
        capabilities: { 'layout.read': true, 'performance.sample': true, 'window.capture': capture },
      });
      if (capture) {
        await expect(bar).toContainText('One screenshot was authorized');
        const image = await sdk.capture(target);
        if (!image.ok || !('image' in image)) throw new Error('missing paired screenshot');
        expect(image.image.data.startsWith('iVBORw0KGgo')).toBe(true);
      }
      expect(await sdk.capture(target)).toEqual({ ok: false, error: 'forbidden' });
      const snapshot = await sdk.read(target);
      expect(snapshot).toMatchObject({ ok: true, layout: { tab: 1 } });
      expect(JSON.stringify(snapshot)).not.toContain(remote.hubId);
      expect(await sdk.sample(target)).toMatchObject({ ok: true, target, timing: { intervals: 12 } });
      if (scenario === 'switch' || another) {
        await d.switchHub(another?.hubId ?? 'local');
        await expect(d.win.getByTestId('layout-notice')).toHaveCount(0);
      } else {
        const key = await d.devicePubkey();
        const devices = await instance.api<{ devices: { id: string; pubkey: string }[] }>('GET', '/api/devices');
        const id = devices.devices.find((device) => device.pubkey === key)!.id;
        await instance.revokeDevice(id);
        await expect(bar).toHaveCount(0);
      }
      expect(await sdk.readPaneActivity(target)).toEqual({ ok: false, error: 'unavailable' });
      expect(await sdk.capabilities(target)).toEqual({ ok: false, error: 'unavailable' });
      expect(await sdk.sample(target)).toEqual({ ok: false, error: 'unavailable' });
      expect(await sdk.read(target)).toEqual({ ok: false, error: 'unavailable' });
      expect(await sdk.list()).toEqual({ ok: false, error: 'unavailable' });
    } finally {
      client?.close();
      writer?.destroy();
      if (input !== undefined) closeSync(input);
      try {
        if (desktop) await desktop.close();
        else await home.remove();
      } finally {
        await other?.stop();
      }
    }
  });
}
