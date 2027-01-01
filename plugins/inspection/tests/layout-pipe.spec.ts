import { spawnSync } from 'node:child_process';
import { openSync, constants, writeSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { layoutClient, locateView, locatePanel } from '../../../scripts/layout-client';
import { createInterface } from 'node:readline';
import { Desktop, desktopUnavailable } from '../../../e2e/harness/desktop';
import { Instance } from '../../../e2e/harness/instance';
import { ALIAS, SSHMachine, sshUnavailable } from '../../../e2e/harness/sshd';
import { TestHome } from '../../../e2e/harness/home';
import { expect, test } from '../../../e2e/harness/fixtures';
import { explorer, newTerminalTab, showPanel } from '../../../e2e/harness/ui';
import { waitFor } from '../../../e2e/harness/wait';
import { desktopLayoutOperations } from '../../../packages/desktop-contract/src/contract/inspectionRpc';
import type { InspectionResult } from '../../../packages/desktop-contract/src/contract/inspection';

// The real launcher pipes and preload, with an isolated native dialog answer.
// The production unattended-dialog switch must not decide this confirmation.
// Consolidated into 2 cold Electron launches (`--layout-stdio` and `--layout-mcp`)
// plus the normal-launch check on the shared worker desktop.

test('layout inspection is off on a normal launch', async ({ app }) => {
  await expect(app.getByTestId('layout-notice')).toHaveCount(0);
  const offer = await app.evaluate(() =>
    (window as unknown as { desktopShell: { plugin(id: string): { call(name: string): Promise<boolean> } | undefined } }).desktopShell
      .plugin('inspection')
      ?.call('offer'),
  );
  expect(offer).toBe(false);
});

const CAPABILITIES = {
  'layout.read': true,
  'panes.activity': true,
  'plugins.list': true,
  'window.capture': true,
  'performance.sample': true,
};

interface PipeSession {
  home: TestHome;
  desktop: Desktop;
  input: number;
  lines: string[];
  serial: number;
  send(payload: unknown): Promise<Record<string, unknown>>;
  request(op: string, args?: Record<string, unknown>): Promise<InspectionResult>;
  close(): Promise<void>;
}

async function launchPipeSession(mode: 'stdio' | 'mcp'): Promise<PipeSession> {
  const home = new TestHome({ 'appearance.language': 'en' });
  let desktop: Desktop | undefined;
  let input: number | undefined;
  try {
    const fifo = join(home.dir, 'layout-input');
    expect(spawnSync('mkfifo', ['-m', '600', fifo]).status).toBe(0);
    input = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    const d = (desktop = await Desktop.launch({ home, layoutPipe: mode }));
    const lines: string[] = [];
    createInterface({ input: d.app.process().stdout! }).on('line', (line) => {
      if (line.startsWith('{')) lines.push(line);
    });
    const session: PipeSession = {
      home,
      desktop: d,
      input,
      lines,
      serial: 0,
      async send(payload: unknown) {
        writeSync(input!, JSON.stringify(payload) + '\n');
        const line = await waitFor(async () => lines.shift(), { what: 'layout pipe reply', timeout: 5000 });
        return JSON.parse(line);
      },
      async request(op: string, args: Record<string, unknown> = {}): Promise<InspectionResult> {
        if (mode === 'stdio') return (await session.send({ op, ...args })) as unknown as InspectionResult;
        const r = (await session.send({
          jsonrpc: '2.0',
          id: ++session.serial,
          method: 'tools/call',
          params: {
            name: desktopLayoutOperations.find((tool) => tool.op === op)?.name,
            arguments: args,
          },
        })) as { result: { content: Array<{ text: string }> } };
        return JSON.parse(r.result.content[0]!.text);
      },
      async close() {
        closeSync(input!);
        await d.close();
      },
    };
    await d.localReady();
    return session;
  } catch (err) {
    if (input !== undefined) closeSync(input);
    if (desktop) await desktop.close().catch(() => {});
    else await home.remove().catch(() => {});
    throw err;
  }
}

async function stubConfirmDialog(d: Desktop, opts: { allow: boolean; focus?: boolean; hubId?: string }): Promise<void> {
  await d.app.evaluate(({ dialog, BrowserWindow }, { allow, focus, hubId }) => {
    if (focus) {
      for (const w of BrowserWindow.getAllWindows()) {
        w.isFocused = () => true;
        w.webContents.isFocused = () => true;
      }
    }
    let dialogs = 0;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      dialogs++;
      const box = args.at(-1) as {
        defaultId: number;
        cancelId: number;
        detail?: string;
        buttons: string[];
        signal?: AbortSignal;
        checkboxLabel?: string;
      };
      const ok =
        dialogs === 1 &&
        allow &&
        box.signal?.aborted !== true &&
        box.defaultId === 1 &&
        box.cancelId === 1 &&
        box.buttons[0] === 'Allow' &&
        box.checkboxLabel === undefined &&
        (!hubId || (box.detail?.includes(hubId) && box.detail?.includes('Machine local')));
      return { response: ok ? 0 : 1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, opts);
}

test.describe.serial('stdio layout inspection (shared Electron launch)', () => {
  let session: PipeSession | undefined;

  test.beforeAll(async ({}, info) => {
    const why = desktopUnavailable();
    info.skip(!!why || process.platform === 'win32', why ?? 'POSIX input fixture');
    session = await launchPipeSession('stdio');
  });

  test.afterAll(async () => {
    await session?.close();
    session = undefined;
  });

  test('sdk client reads layout, activity, panel/view bounds, and revokes on new workspace', async ({}, info) => {
    const s = session!;
    const d = s.desktop;
    const bar = d.win.getByTestId('layout-notice');
    await expect(bar).toBeVisible();
    await newTerminalTab(d.win);
    await expect(bar).toBeVisible();
    await showPanel(d.win, 'Explorer');

    expect(await s.request('window.list')).toEqual({ ok: false, error: 'forbidden' });
    await stubConfirmDialog(d, { allow: true });
    await bar.getByRole('button', { name: 'Review request' }).click();
    await expect(bar).toContainText('Sharing this workspace');
    expect(await s.request('window.list', { machine: 'local' })).toEqual({ ok: false, error: 'invalid_request' });

    const current = async () => {
      const listed = await s.request('window.list');
      if (!listed.ok || !('windows' in listed)) throw new Error('layout not available: ' + JSON.stringify(listed));
      const target = listed.windows[0]!;
      return { target, reply: await s.request('layout.read', target) };
    };
    let first = await current();
    const panel = d.win.locator('aside.panel[data-panel="files"]');
    const panelBounds = await panel.boundingBox();
    if (!panelBounds) throw Error('missing explorer panel');
    const panelRect = Object.fromEntries(Object.entries(panelBounds).map(([k, v]) => [k, Math.round(v)]));
    if (!first.reply.ok || !('layout' in first.reply)) throw Error('missing layout');
    expect(locatePanel(first.reply, { id: 'files' })).toMatchObject({
      status: 'found',
      target: first.target,
      selected: 'right',
      rect: panelRect,
    });
    expect(await s.request('plugins.list', first.target)).toMatchObject({
      ok: true,
      target: first.target,
      plugins: expect.arrayContaining([expect.objectContaining({ id: 'files', enabled: true })]),
    });
    let activityReply = await s.request('panes.activity', first.target);
    if (!activityReply.ok && 'error' in activityReply && activityReply.error === 'unavailable') {
      first = await current();
      activityReply = await s.request('panes.activity', first.target);
    }
    const activity = { ok: true, target: first.target, activity: [{ index: 0, kind: 'terminal', status: 'live' }] };
    expect(activityReply).toEqual(activity);
    expect(await s.request('window.capabilities', first.target)).toMatchObject({
      ok: true,
      target: first.target,
      capabilities: CAPABILITIES,
    });
    expect(first.reply).toMatchObject({ ok: true, layout: { panes: [{ role: 'terminal', focused: true }] } });
    expect(JSON.stringify(first.reply)).not.toMatch(/activity|cwd|title|\/Users|token|path":/i);
    expect(await s.request('performance.sample', first.target)).toMatchObject({
      ok: true,
      target: first.target,
      timing: { intervals: 12 },
    });

    const writer = new Writable({
      write(chunk, _encoding, done) {
        writeSync(s.input, chunk);
        done();
      },
    });
    const sdk = layoutClient(d.app.process().stdout!, writer);
    try {
      const list = await sdk.list();
      if (!list.ok || !('windows' in list)) throw Error('missing SDK window');
      expect(await sdk.capabilities(list.windows[0]!)).toMatchObject({ ok: true, capabilities: CAPABILITIES });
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
        rect: Object.fromEntries(Object.entries(bounds).map(([k, v]) => [k, Math.round(v)])),
      });
      await d.win.locator('.sidebar-head [data-head-action="workspace.new"]').click();
      const create = d.win.getByRole('dialog', { name: /^New workspace/ });
      await create.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(create).toHaveCount(0);
      await expect(bar.getByRole('button', { name: 'Review request' })).toBeVisible();
      expect(await sdk.list()).toEqual({ ok: false, error: 'forbidden' });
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
      s.lines.length = 0;
    }
  });

  test('window.capture masks secret text and stays repeatable within one sharing grant', async ({}, info) => {
    const s = session!;
    const d = s.desktop;
    const bar = d.win.getByTestId('layout-notice');
    await expect(bar.getByRole('button', { name: 'Review request' })).toBeVisible();
    await stubConfirmDialog(d, { allow: true, focus: true });
    await bar.getByRole('button', { name: 'Review request' }).click();
    await expect(bar).toContainText('Sharing this workspace');

    const listed = await s.request('window.list');
    if (!listed.ok || !('windows' in listed)) throw new Error('layout not available');
    const target = listed.windows[0]!;
    await d.win.evaluate(async () => {
      const el = document.createElement('div');
      el.id = 'e2e-capture-secret';
      el.style.cssText = 'position:fixed;left:0;top:0;width:120px;height:60px;background:red;z-index:9999';
      el.textContent = 'API_KEY=example';
      const ordinary = el.cloneNode() as HTMLElement;
      ordinary.id = 'e2e-capture-ordinary';
      ordinary.style.left = '180px';
      ordinary.textContent = 'host:/tmp/project';
      document.body.append(el, ordinary);
      await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    });
    try {
      const snap = (await s.send({ op: 'window.capture', ...target })) as {
        ok: boolean;
        error?: string;
        image: { mimeType: string; data: string };
      };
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
      const secondSnap = (await s.send({ op: 'window.capture', ...target })) as { ok: boolean; error?: string };
      expect(secondSnap.ok, secondSnap.error).toBe(true);
    } finally {
      await d.win.evaluate(() => {
        document.getElementById('e2e-capture-secret')?.remove();
        document.getElementById('e2e-capture-ordinary')?.remove();
      });
    }
    await d.win.reload();
    await expect(d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' })).toBeVisible();
  });

  test('paired layout stops after hub switch, second hub switch, and device revocation', async ({ instance }) => {
    const s = session!;
    const d = s.desktop;
    let other: Instance | undefined;
    let writer: Writable | undefined;
    let client: ReturnType<typeof layoutClient> | undefined;
    const targets: string[] = [];
    const hubIds: string[] = [];
    try {
      writer = new Writable({
        write(bytes, _enc, done) {
          writeSync(s.input, bytes);
          done();
        },
      });
      const sdk = (client = layoutClient(d.app.process().stdout!, writer));
      expect(await sdk.list()).toEqual({ ok: false, error: 'forbidden' });

      other = await Instance.start();
      const second = await d.pairRemote(other, { name: 'Same' });
      targets.push(second.target);
      hubIds.push(second.hubId);

      const remote = await d.connectRemote(instance, { name: 'Same' });
      targets.push(remote.target);
      hubIds.push(remote.hubId);
      const bar = d.win.getByTestId('layout-notice');
      await expect(bar).toBeVisible();
      await newTerminalTab(d.win);
      await expect(bar).toBeVisible();
      await newTerminalTab(d.win);
      await expect(bar).toBeVisible();

      const approvePaired = async (capture: boolean) => {
        await stubConfirmDialog(d, { allow: true, focus: capture, hubId: remote.hubId });
        await d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' }).click();
        await expect(d.win.getByTestId('layout-notice')).toContainText('Sharing this workspace');
        const list = await sdk.list();
        if (!list.ok || !('windows' in list)) throw Error('paired inspection not available');
        const target = list.windows[0]!;
        expect(await sdk.readPaneActivity(target)).toEqual({
          ok: true,
          target,
          activity: [{ index: 0, kind: 'terminal', status: 'live' }],
        });
        expect(await sdk.capabilities(target)).toMatchObject({ ok: true, target, capabilities: CAPABILITIES });
        if (capture) {
          const image = await sdk.capture(target);
          if (!image.ok || !('image' in image)) throw new Error('missing paired screenshot');
          expect(image.image.data.startsWith('iVBORw0KGgo')).toBe(true);
        }
        const snapshot = await sdk.read(target);
        expect(snapshot).toMatchObject({ ok: true, layout: { tab: 1 } });
        expect(JSON.stringify(snapshot)).not.toContain(remote.hubId);
        expect(await sdk.sample(target)).toMatchObject({ ok: true, target, timing: { intervals: 12 } });
        return target;
      };

      const assertForbidden = async (target: { window: string; revision: number }) => {
        expect(await sdk.readPaneActivity(target)).toEqual({ ok: false, error: 'forbidden' });
        expect(await sdk.capabilities(target)).toEqual({ ok: false, error: 'forbidden' });
        expect(await sdk.sample(target)).toEqual({ ok: false, error: 'forbidden' });
        expect(await sdk.read(target)).toEqual({ ok: false, error: 'forbidden' });
        expect(await sdk.list()).toEqual({ ok: false, error: 'forbidden' });
      };

      // 1. Switch to local hub stops sharing and re-offers.
      const t1 = await approvePaired(false);
      await d.switchHub('local');
      await expect(d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' })).toBeVisible();
      await assertForbidden(t1);

      // 2. Re-enter remote, approve, switch to second paired hub -> stops sharing and re-offers.
      await d.switchHub(remote.hubId);
      await expect(d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' })).toBeVisible();
      const t2 = await approvePaired(false);
      await d.switchHub(second.hubId);
      await expect(d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' })).toBeVisible();
      await assertForbidden(t2);

      // 3. Re-enter remote, approve with capture, revoke device -> bar disappears & forbidden.
      await d.switchHub(remote.hubId);
      await expect(d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' })).toBeVisible();
      const t3 = await approvePaired(true);
      const key = await d.devicePubkey();
      const devices = await instance.api<{ devices: { id: string; pubkey: string }[] }>('GET', '/api/devices');
      const id = devices.devices.find((device) => device.pubkey === key)!.id;
      await instance.revokeDevice(id);
      await expect(d.win.getByTestId('layout-notice')).toHaveCount(0);
      await assertForbidden(t3);
    } finally {
      client?.close();
      writer?.destroy();
      s.lines.length = 0;
      await d.switchHub('local').catch(() => {});
      for (const hid of hubIds) {
        await d.win
          .evaluate(async (id) => {
            const sh = (window as unknown as { desktopShell: { hubs: { remove(hubId: string): Promise<boolean> } } }).desktopShell;
            await sh.hubs.remove(id);
          }, hid)
          .catch(() => {});
      }
      for (const t of targets) d.unregisterRemoteTarget(t);
      await other?.stop().catch(() => {});
    }
  });

  test('narrow resize invalidates stale target and Stop sharing ends delegation permanently', async ({}, info) => {
    const s = session!;
    const d = s.desktop;
    const bar = d.win.getByTestId('layout-notice');
    await expect(bar.getByRole('button', { name: 'Review request' })).toBeVisible();
    await stubConfirmDialog(d, { allow: true });
    await bar.getByRole('button', { name: 'Review request' }).click();
    const stop = bar.getByRole('button', { name: 'Stop sharing' });
    await expect(bar).toContainText('Sharing this workspace');

    const current = async () => {
      const listed = await s.request('window.list');
      if (!listed.ok || !('windows' in listed)) throw new Error('layout not available');
      const target = listed.windows[0]!;
      return { target, reply: await s.request('layout.read', target) };
    };
    const first = await current();
    await newTerminalTab(d.win);
    expect(await s.request('layout.read', first.target)).toEqual({ ok: false, error: 'stale_target' });
    expect((await current()).reply.ok).toBe(true);

    await d.win.mouse.move(300, 350);
    await expect(d.win.locator('.ui-tooltip')).toHaveCount(0);
    await bar.screenshot({ path: info.outputPath('sharing.png') });
    if (await d.win.locator('aside.sidebar').isVisible()) await d.win.locator('[data-sidebar-toggle]').click();
    const cdp = await d.win.context().newCDPSession(d.win);
    try {
      const beforeResize = await current();
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      await expect.poll(() => d.win.evaluate(() => window.innerWidth)).toBe(390);
      expect(await s.request('layout.read', beforeResize.target)).toEqual({ ok: false, error: 'stale_target' });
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
    await expect(bar).toHaveCount(0);
    expect(await s.request('window.list')).toEqual({ ok: false, error: 'unavailable' });
  });
});

test.describe.serial('mcp layout inspection (shared Electron launch)', () => {
  let session: PipeSession | undefined;

  test.beforeAll(async ({}, info) => {
    const why = desktopUnavailable();
    info.skip(!!why || process.platform === 'win32', why ?? 'POSIX input fixture');
    session = await launchPipeSession('mcp');
  });

  test.afterAll(async () => {
    await session?.close();
    session = undefined;
  });

  test('mcp tools list, dock focus, sidebar.show, plugins.apply, and reload revocation', async () => {
    const s = session!;
    const d = s.desktop;
    const bar = d.win.getByTestId('layout-notice');
    await expect(bar).toBeVisible();
    await newTerminalTab(d.win);
    await expect(await explorer(d.win)).toBeVisible();
    await d.win
      .getByRole('navigation', { name: 'Panels' })
      .getByRole('button', { name: 'Explorer', exact: true })
      .click({ button: 'right' });
    await d.win.getByRole('menuitem', { name: 'Move to Bottom' }).click();
    await expect(d.win.locator('section.dock[data-panel="files"]')).toBeVisible();

    const hello = (await s.send({ jsonrpc: '2.0', id: ++s.serial, method: 'initialize' })) as { result: { capabilities: unknown } };
    expect(hello.result.capabilities).toEqual({ tools: {} });
    const tools = (await s.send({ jsonrpc: '2.0', id: ++s.serial, method: 'tools/list' })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(tools.result.tools.map((t) => t.name)).toEqual([
      'list_windows',
      'read_layout',
      'sample_frame_timing',
      'capture_window',
      'window_capabilities',
      'show_sidebar',
      'read_pane_activity',
      'list_plugins',
      'apply_plugin_switch',
    ]);
    expect(await s.request('window.list')).toEqual({ ok: false, error: 'forbidden' });

    await stubConfirmDialog(d, { allow: true, focus: true });
    await bar.getByRole('button', { name: 'Review request' }).click();
    const stop = bar.getByRole('button', { name: 'Stop sharing' });
    await expect(bar).toContainText('Sharing this workspace');

    const current = async () => {
      const listed = await s.request('window.list');
      if (!listed.ok || !('windows' in listed)) throw new Error('layout not available');
      const target = listed.windows[0]!;
      return { target, reply: await s.request('layout.read', target) };
    };
    const first = await current();
    const panel = d.win.locator('section.dock[data-panel="files"]');
    const bounds = await panel.boundingBox();
    if (!bounds) throw Error('missing explorer panel');
    const rect = Object.fromEntries(Object.entries(bounds).map(([k, v]) => [k, Math.round(v)]));
    if (!first.reply.ok || !('layout' in first.reply)) throw Error('missing layout');
    expect(locatePanel(first.reply, { id: 'files' })).toMatchObject({
      status: 'found',
      target: first.target,
      selected: 'bottom',
      rect,
    });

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
      expect(await s.request('layout.read', atDock.target)).toEqual({ ok: false, error: 'stale_target' });
      expect(await s.request('sidebar.show', atDock.target)).toEqual({ ok: false, error: 'stale_target' });
      const hidden = await current();
      expect(hidden.reply).toMatchObject({ ok: true, layout: { keyboardFocus: null, sidebarOpen: false } });
      expect(await s.request('window.capabilities', hidden.target)).toEqual({
        ok: true,
        target: hidden.target,
        capabilities: { ...CAPABILITIES, 'sidebar.show': true, 'plugins.apply': true },
      });
      expect(await s.request('sidebar.show', hidden.target)).toEqual({
        ok: true,
        target: hidden.target,
        sidebar: { open: true, changed: true },
      });
      await expect(d.win.locator('aside.sidebar')).toBeVisible();
      const shown = await current();
      expect(shown.reply).toMatchObject({ layout: { sidebarOpen: true } });
      expect(await s.request('plugins.apply', { ...atDock.target, plugin: { id: 'whiteboard', enabled: false } })).toEqual({
        ok: false,
        error: 'stale_target',
      });
      expect(await s.request('plugins.apply', { ...shown.target, plugin: { id: 'whiteboard', enabled: false } })).toEqual({
        ok: true,
        target: shown.target,
        pluginSwitch: { id: 'whiteboard', enabled: false },
      });
      expect(await d.api('GET', '/api/backend/settings')).toMatchObject({
        values: { 'plugins.whiteboard.enabled': { value: false, source: 'global' } },
      });
      const switched = await current();
      expect(await s.request('plugins.list', switched.target)).toMatchObject({
        plugins: expect.arrayContaining([expect.objectContaining({ id: 'whiteboard', enabled: false })]),
      });
    } finally {
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      await cdp.detach();
    }

    await newTerminalTab(d.win);
    expect(await s.request('layout.read', first.target)).toEqual({ ok: false, error: 'stale_target' });
    expect((await current()).reply.ok).toBe(true);
    await d.win.reload();
    await expect(bar.getByRole('button', { name: 'Review request' })).toBeVisible();
    expect(await s.request('window.list')).toEqual({ ok: false, error: 'forbidden' });
  });

  test('machine-scoped plugin switch resets SSH machine override cleanly', async ({}, info) => {
    const whySsh = sshUnavailable();
    info.skip(!!whySsh, whySsh);
    const s = session!;
    const d = s.desktop;
    const ssh = await SSHMachine.start({ home: s.home.dir, name: s.home.name, bin: s.home.bin });
    let addedId = '';
    try {
      const added = await d.api<{ id: string }>('POST', '/api/machines', { target: ALIAS, label: '' });
      const remoteId = (addedId = added.id);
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

      const bar = d.win.getByTestId('layout-notice');
      await expect(bar.getByRole('button', { name: 'Review request' })).toBeVisible();
      await stubConfirmDialog(d, { allow: true, focus: true });
      await bar.getByRole('button', { name: 'Review request' }).click();
      const stop = bar.getByRole('button', { name: 'Stop sharing' });
      await expect(bar).toContainText('Sharing this workspace');

      const current = async () => {
        const listed = await s.request('window.list');
        if (!listed.ok || !('windows' in listed)) throw new Error('layout not available');
        const target = listed.windows[0]!;
        return { target, reply: await s.request('layout.read', target) };
      };
      const cdp = await d.win.context().newCDPSession(d.win);
      try {
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        await stop.focus();
        const before = await current();
        const gui = { id: 'gui', inherited: true };
        expect(await s.request('plugins.list', before.target)).toMatchObject({
          plugins: expect.arrayContaining([expect.objectContaining({ ...gui, override: false, enabled: false })]),
        });
        expect(await s.request('plugins.apply', { ...before.target, plugin: { id: 'gui', scope: 'machine', enabled: null } })).toEqual({
          ok: true,
          target: before.target,
          pluginSwitch: { id: 'gui', scope: 'machine', enabled: null },
        });
        const after = await current();
        expect(await s.request('plugins.list', after.target)).toMatchObject({
          plugins: expect.arrayContaining([expect.objectContaining({ ...gui, override: null, enabled: true })]),
        });
        const state = await d.api<{ values: Record<string, { value: boolean; machines?: Record<string, boolean> }> }>(
          'GET',
          '/api/backend/settings',
        );
        const row = state.values['gui.enabled']!;
        expect(row.value).toBe(true);
        expect(row.machines ?? {}).toEqual({});
      } finally {
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
        await cdp.detach();
      }
    } finally {
      if (addedId) {
        const localWs = d.win.locator('.machine').filter({ hasText: '(local)' }).locator('.ws-item').first();
        await localWs.click().catch(() => {});
        await d.api('DELETE', `/api/machines/${addedId}`).catch(() => {});
      }
      await ssh.remove();
      await d.win.reload();
      await expect(d.win.getByTestId('layout-notice').getByRole('button', { name: 'Review request' })).toBeVisible();
    }
  });

  test('denying native confirmation closes delegation permanently', async () => {
    const s = session!;
    const d = s.desktop;
    const bar = d.win.getByTestId('layout-notice');
    await expect(bar.getByRole('button', { name: 'Review request' })).toBeVisible();
    await stubConfirmDialog(d, { allow: false });
    await bar.getByRole('button', { name: 'Review request' }).click();
    await expect(bar).toHaveCount(0);
    expect(await s.request('window.list')).toEqual({ ok: false, error: 'unavailable' });
  });
});
