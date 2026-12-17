import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import {
  LayoutDelegation,
  approveSharing,
  beginConfirmation,
  clearOffer,
  createSharingState,
  launchLayout,
  offerSharing,
  serveLayout,
  stopSharing,
  updateChannel,
  type InspectionBinding,
} from '../delegation';
import { desktopEndpoints } from '../contract';
import { installInspectionDesktop } from '../index';
import { bindRemoteSession, createDesktopPluginHost, type DesktopPluginIpc } from '../../../../desktop/src/pluginHost';
import type { RemoteSessionSnapshot } from '../../../../desktop/src/remoteRouter';
import { decodeSpecParams, decodeSpecResult, endpointPermits } from '@workspace/desktop-contract';

const list = { op: 'window.list' } as const;
const target = { window: '01234567-89ab-4def-a123-456789abcdef', revision: 1 };
const read = { op: 'layout.read', ...target } as const;
const listed = { ok: true, windows: [target] } as const;
const reply = { id: 1, result: { ok: true, windows: [target] } } as const;
const unavailable = { ok: false, error: 'unavailable' };

test('sharing state transitions enforce unshared -> confirming -> sharing invariants', () => {
  const local: InspectionBinding = { kind: 'local', current: () => true };
  const paired: InspectionBinding = { kind: 'paired', current: () => true };
  const stale: InspectionBinding = { kind: 'local', current: () => false };

  const initial = createSharingState();
  assert.deepEqual(initial, { kind: 'unshared', closed: false });
  assert.equal(beginConfirmation(initial), undefined);
  assert.equal(approveSharing(initial), undefined);
  assert.equal(updateChannel(initial, { kind: 'idle' }), undefined);

  // Stale binding cannot be offered; live binding can be offered and replaced while unshared.
  assert.equal(offerSharing(initial, stale), initial);
  const offeredLocal = offerSharing(initial, local);
  assert.deepEqual(offeredLocal, { kind: 'unshared', closed: false, binding: local });
  const offeredPaired = offerSharing(offeredLocal, paired);
  assert.deepEqual(offeredPaired, { kind: 'unshared', closed: false, binding: paired });

  // Clearing an offer only clears a matching binding and leaves the session open for re-offer.
  assert.equal(clearOffer(offeredPaired, local), offeredPaired);
  const cleared = clearOffer(offeredPaired, paired);
  assert.deepEqual(cleared, { kind: 'unshared', closed: false });
  assert.equal(beginConfirmation(cleared), undefined);

  // Confirm -> approve -> channel update -> stop.
  const confirming = beginConfirmation(offeredPaired);
  assert.deepEqual(confirming, { kind: 'confirming', binding: paired });
  assert.equal(offerSharing(confirming!, local), confirming);
  assert.equal(beginConfirmation(confirming!), undefined);
  assert.equal(updateChannel(confirming!, { kind: 'idle' }), undefined);

  const sharing = approveSharing(confirming!);
  assert.deepEqual(sharing, { kind: 'sharing', binding: paired, channel: { kind: 'idle' } });
  assert.equal(offerSharing(sharing!, local), sharing);
  assert.equal(beginConfirmation(sharing!), undefined);
  assert.equal(approveSharing(sharing!), undefined);

  const deliver = () => {};
  const waiting = updateChannel(sharing!, { kind: 'waiting', deliver });
  assert.deepEqual(waiting, { kind: 'sharing', binding: paired, channel: { kind: 'waiting', deliver } });

  const stopped = stopSharing(waiting!);
  assert.equal(stopped.changed, true);
  assert.deepEqual(stopped.next, { kind: 'unshared', closed: true });
  assert.deepEqual(stopped.channel, { kind: 'waiting', deliver });

  // Once closed, no further offers, confirmations or second stops take effect.
  assert.equal(offerSharing(stopped.next, local), stopped.next);
  assert.equal(beginConfirmation(stopped.next), undefined);
  assert.deepEqual(stopSharing(stopped.next), { next: stopped.next, changed: false });
});

test('launch is opt-in and main-window IPC refuses foreign input and extra layout content', () => {
  const ignore = () => assert.fail();
  assert.equal(launchLayout([], ignore), undefined);
  assert.equal(launchLayout(['--layout-stdio', '--layout-mcp'], ignore), undefined);
  for (const name of ['allow', 'offer', 'stop', 'next'] as const) {
    const ep = desktopEndpoints[name];
    assert.ok(ep.channel.startsWith('desktop:plugin:inspection:'));
    assert.ok(endpointPermits(ep, 'main', 'local', 'darwin'));
    assert.equal(endpointPermits(ep, 'main', 'remote', 'darwin'), true);
    assert.equal(endpointPermits(ep, 'detached', 'local', 'darwin'), false);
  }
  assert.equal('claimAction' in desktopEndpoints, false);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, true).ok, true);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, false).ok, true);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, { layout: true }).ok, false);
  const pane = { role: 'terminal', index: 0, focused: true, rect: null };
  const panel = { id: 'files', command: 'view.panel.files', selected: 'right' };
  const layout = { version: 5, workspace: 1, tab: 0, panes: [pane], panels: [panel], viewport: { width: 30, height: 40 } };
  const acceptable = (body: unknown) => decodeSpecParams(desktopEndpoints.next, { id: 3, result: { ok: true, target, layout: body } }).ok;
  assert.ok(acceptable(layout));
  const rect = { x: 5, y: 2, width: 10, height: 30 };
  assert.ok(acceptable({ ...layout, panels: [{ ...panel, rect }] }));
  assert.ok(acceptable({ ...layout, keyboardFocus: null }));
  assert.ok(acceptable({ ...layout, panes: [{ ...pane, rect }], keyboardFocus: { pane: 0 } }));
  assert.ok(acceptable({ ...layout, panels: [{ ...panel, rect }], keyboardFocus: { panel: 'files' } }));
  assert.ok(acceptable({ ...layout, panels: [{ ...panel, rect: null }] }));
  const editor = { ...pane, rect, role: 'plugin', view: { plugin: 'files', kind: 'editor' } };
  assert.ok(acceptable({ ...layout, panes: [editor] }));
  assert.ok(acceptable({ ...layout, panes: [{ ...editor, view: { plugin: 'files', kind: 'panel', panel: 'files' } }] }));
  for (const unsafe of [
    { panes: [{ ...editor, role: 'terminal' }] },
    { panes: [{ ...editor, rect: null }] },
    { panes: [{ ...editor, view: { ...editor.view, path: '/private' } }] },
    { panes: [{ ...editor, view: { plugin: 'files', kind: 'private/path' } }] },
    { panes: [{ ...editor, view: { plugin: 'files', kind: 'panel' } }] },
    { panes: [{ ...editor, view: { plugin: 'files', kind: 'panel', panel: 'missing' } }] },
    { cwd: 'private' },
    { keyboardFocus: { pane: 0 } },
    { keyboardFocus: { panel: 'files' } },
    { panes: [{ ...pane, rect }], keyboardFocus: { pane: 1 } },
    { panes: [{ ...pane, rect }], keyboardFocus: { pane: 0, text: 'private' } },
    { panels: [{ ...panel, rect }], keyboardFocus: { panel: 'hidden' } },
    { panels: [{ ...panel, rect }], keyboardFocus: { panel: 'files', pane: 0 } },
    { panels: [{ ...panel, command: 'private/path' }] },
    { panels: [{ ...panel, selected: 'private' }] },
    { panels: [panel, { ...panel, id: 'second' }] },
    { panels: [panel, { ...panel, selected: 'bottom' }] },
    { panels: [{ ...panel, scope: 'private' }] },
    { panels: [{ ...panel, rect, selected: null }] },
    { panels: [{ ...panel, rect: { ...rect, text: 'private' } }] },
    { panels: [{ ...panel, rect: { ...rect, x: Infinity } }] },
    { panels: [{ ...panel, rect: { ...rect, width: 0 } }] },
    { panes: [{ ...pane, text: 'private' }] },
    { panels: Array(129).fill(panel) },
    { viewport: null },
    { workspace: null },
    { viewport: { ...layout.viewport, x: 4 } },
    { panes: [{ ...pane, role: 'secret' }] },
  ])
    assert.equal(acceptable({ ...layout, ...unsafe }), false);
});

test('one native confirmation, re-offer before confirmation, no second grant after denial', async () => {
  const log: string[] = [];
  const d = new LayoutDelegation((v) => log.push(v));
  assert.equal(d.phase, 'unshared');
  assert.equal(d.bound, false);
  assert.equal(await d.allow(async () => true), false);
  assert.equal(await d.next(null), null);
  assert.deepEqual(await d.request(list), { ok: false, error: 'forbidden' });

  // While unshared, offer can be replaced (e.g. hub switch before confirmation).
  const firstBinding: InspectionBinding = { kind: 'local', current: () => true };
  const secondBinding: InspectionBinding = { kind: 'paired', current: () => true };
  assert.ok(d.offer(firstBinding));
  assert.equal(d.bound, false);
  assert.ok(d.offer(secondBinding));
  assert.equal(d.bound, false);

  const closed = new LayoutDelegation(() => {});
  const prompted = Promise.withResolvers<void>();
  closed.offer({ kind: 'local', current: () => true });
  const pending = closed.allow(() => {
    prompted.resolve();
    return new Promise(() => {});
  });
  await prompted.promise;
  assert.equal(closed.phase, 'confirming');
  assert.equal(closed.bound, true);
  closed.stop();
  assert.equal(await pending, false);
  assert.equal(closed.phase, 'unshared');
  assert.equal(closed.bound, false);

  const prompt = Promise.withResolvers<boolean>();
  const granting = d.allow(() => prompt.promise);
  assert.equal(d.phase, 'confirming');
  assert.equal(d.bound, true);
  assert.equal(await d.allow(async () => true), false);
  assert.deepEqual(await d.request({ ...list, user: 'private' }), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await d.request(list), { ok: false, error: 'forbidden' });
  prompt.resolve(false);
  assert.equal(await granting, false);
  assert.equal(d.offer({ kind: 'local', current: () => true }), false);
  assert.equal(await d.allow(async () => true), false);
  assert.deepEqual(await d.request(list), unavailable);
  assert.deepEqual(log, ['summary denied=2', 'closed']);
});

test('stop and target loss discard held replies and stale approvals', async () => {
  for (const reason of ['lost', 'stop', 'different', 'pending', 'late'] as const) {
    let live = true;
    const d = new LayoutDelegation(() => {});
    assert.ok(d.offer({ kind: 'local', current: () => live }));
    const allow = d.allow(async () => true);
    if (reason === 'pending') {
      d.stop();
      assert.equal(await allow, false);
      continue;
    }
    assert.equal(await allow, true);
    assert.equal(d.phase, 'sharing');
    const first = d.next(null);
    const result = d.request(list);
    assert.deepEqual(await first, { id: 1, request: list });
    assert.deepEqual(await d.request(list), unavailable);
    if (reason === 'lost') live = false;
    if (reason === 'stop') d.stop();
    const pending = d.next({ id: reason === 'different' ? 2 : 1, result: { ok: true, windows: [target] } });
    if (reason === 'late') d.stop();
    assert.deepEqual(await result, unavailable);
    assert.equal(await pending, null);
    d.stop();
  }
});

test('a different returned revision cannot satisfy a layout request', async () => {
  const d = new LayoutDelegation(() => {});
  d.offer({ kind: 'local', current: () => true });
  await d.allow(async () => true);
  const first = d.next(null);
  const result = d.request(read);
  assert.deepEqual(await first, { id: 1, request: read });
  await d.next({
    id: 1,
    result: {
      ok: true,
      target: { ...target, revision: 2 },
      layout: { version: 5, workspace: 0, tab: 0, panes: [], panels: [], viewport: { width: 960, height: 540 } },
    },
  });
  assert.deepEqual(await result, unavailable);
});

test('stdio handles fragmented UTF-8, pipe close and malformed or oversized input', { timeout: 5000 }, async () => {
  for (const bad of [Buffer.from('x'.repeat(4097)), Buffer.from('{?!}\n'), Buffer.from([255, 10])]) {
    const input = new PassThrough(),
      output = new PassThrough();
    const stopped = Promise.withResolvers<void>();
    const { session, close } = serveLayout(input, output, 'stdio', (code) => {
      if (code === 'closed') stopped.resolve();
    });
    try {
      session.offer({ kind: 'local', current: () => true });
      await session.allow(async () => true);
      const next = session.next(null);
      const data = once(output, 'data');
      input.write('{"op":"win');
      input.write('dow.list"}\n');
      assert.deepEqual(await next, { id: 1, request: list });
      const waiting = session.next({ id: reply.id, result: { ok: true, windows: [target] } });
      assert.deepEqual(JSON.parse(String((await data)[0])), listed);
      input.write(bad);
      await stopped.promise;
      assert.equal(await waiting, null);
    } finally {
      close();
      input.destroy();
      output.destroy();
    }
  }
});

test('MCP mode lists all layout inspection tools without extra launch flags and stops on pipe close', { timeout: 5000 }, async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  const stopped = Promise.withResolvers<void>();
  const { session, close } = serveLayout(input, output, 'mcp', (code) => {
    if (code === 'closed') stopped.resolve();
  });
  try {
    const send = async (msg: object) => {
      const data = once(output, 'data');
      input.write(JSON.stringify(msg) + '\n');
      return JSON.parse(String((await data)[0]));
    };
    const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.deepEqual(init.result.capabilities, { tools: {} });
    const tools = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(
      tools.result.tools.map((t: { name: string }) => t.name),
      [
        'list_windows',
        'read_layout',
        'sample_frame_timing',
        'capture_window',
        'window_capabilities',
        'show_sidebar',
        'read_pane_activity',
        'list_plugins',
        'apply_plugin_switch',
      ],
    );
    session.offer({ kind: 'local', current: () => true });
    assert.equal(await session.allow(async () => true), true);
    input.end();
    await stopped.promise;
    assert.equal(session.bound, false);
  } finally {
    close();
    input.destroy();
    output.destroy();
  }
});

test('a paired reader is bound to the original live encrypted session', async () => {
  type Peer = NonNullable<RemoteSessionSnapshot['session']>;
  const peer = { mode: 'normal', encrypted: true, handshakeHash: new Uint8Array(32) } as unknown as Peer;
  let current = peer;
  const sessions = {
    snapshot: (hub: string) => (hub === 'chosen' ? { state: 'connected' as const, session: current } : { state: 'disconnected' as const }),
  };
  assert.equal(bindRemoteSession('other', sessions), undefined);
  for (const change of [{ mode: 'pairing' as const }, { encrypted: false }, { handshakeHash: undefined }]) {
    current = { ...peer, ...change };
    assert.equal(bindRemoteSession('chosen', sessions), undefined);
  }
  current = peer;
  const bound = bindRemoteSession('chosen', sessions)!;
  const d = new LayoutDelegation(() => {});
  assert.ok(d.offer({ kind: 'paired', current: bound }));
  assert.equal(
    await d.allow(async () => {
      current = { ...peer };
      return true;
    }),
    false,
  );
  assert.equal(d.bound, false);
});

test('desktop plugin host wires inspection IPC and stops sharing on power, hub switch, remote end and dispose', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const handlers = new Map<string, (ctx: unknown, params: unknown) => unknown>();
  const sends = new Map<string, (ctx: unknown, params: unknown) => void>();
  const registeredFor: string[] = [];
  const ipcForPlugin = (pluginId: string): DesktopPluginIpc => {
    registeredFor.push(pluginId);
    return {
      handle(name, fn) {
        handlers.set(name, fn as (ctx: unknown, params: unknown) => unknown);
      },
      on(name, fn) {
        sends.set(name, fn as (ctx: unknown, params: unknown) => void);
      },
    };
  };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isDestroyed: () => false,
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
  }) as unknown as Electron.BrowserWindow;
  const audits: Array<{ channel: string; message: string }> = [];
  const prompts: Array<{ buttons?: string[]; defaultId?: number; cancelId?: number; message?: string; detail?: string }> = [];
  let session!: LayoutDelegation;
  const controller = createDesktopPluginHost({
    args: ['--layout-stdio'],
    ipcForPlugin,
    audit: (channel, message) => audits.push({ channel, message }),
    mainWindow: () => win,
    mainHubId: () => 'hub-1',
    isSwitchingMainWindow: () => false,
    isQuitting: () => false,
    locale: () => 'en',
    captureWindow: async () => undefined,
    showMessageBox: async (_win, options) => {
      prompts.push(options);
      return { response: 0, checkboxChecked: false };
    },
    remoteSessionAlive: () => () => true,
  });
  controller.install({
    id: 'inspection',
    install: (host) =>
      installInspectionDesktop(host, (_args, audit) => {
        const served = serveLayout(input, output, 'stdio', audit);
        session = served.session;
        return served;
      }),
  });
  try {
    assert.deepEqual(registeredFor, ['inspection']);
    assert.deepEqual([...handlers.keys()].sort(), ['allow', 'next', 'offer']);
    assert.deepEqual([...sends.keys()], ['stop']);
    const ctx = { window: 'main', mode: 'remote', sender: contents };
    assert.equal(handlers.get('offer')!(ctx, undefined), true);
    assert.equal(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), true);
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0]?.buttons, ['Allow', 'Cancel']);
    assert.equal(prompts[0]?.defaultId, 1);
    assert.equal(prompts[0]?.cancelId, 1);
    assert.ok(prompts[0]?.detail?.includes('hub-1'));
    assert.equal(session.phase, 'sharing');
    controller.emitRemoteHubEnd('other-hub');
    assert.equal(session.phase, 'sharing');
    controller.emitRemoteHubEnd('hub-1');
    assert.equal(session.phase, 'unshared');
    assert.ok(audits.some((e) => e.channel === 'shell:layout' && e.message === 'allowed'));
    assert.ok(audits.some((e) => e.channel === 'shell:layout' && e.message === 'closed'));
  } finally {
    controller.dispose();
    input.destroy();
    output.destroy();
  }
});

test('single confirmation grants full capabilities including repeatable capture, activity, plugins, sidebar and timing', async () => {
  const d = new LayoutDelegation(() => {});
  const data = 'iVBORw0KGgoAAA==';
  let captures = 0;
  d.offer({
    kind: 'local',
    current: () => true,
    capture: async () => {
      captures++;
      return data;
    },
  });
  assert.equal(await d.allow(async () => true), true);

  // Capabilities reflect compositor availability intersected with renderer capabilities.
  const capReq = { ...target, op: 'window.capabilities' } as const;
  const caps = {
    'layout.read': true,
    'performance.sample': true,
    'window.capture': true,
    'sidebar.show': true,
    'panes.activity': true,
    'plugins.list': true,
    'plugins.apply': true,
  } as const;
  let poll = d.next(null);
  const capRes = d.request(capReq);
  assert.deepEqual(await poll, { id: 1, request: capReq });
  poll = d.next({ id: 1, result: { ok: true, target, capabilities: caps } });
  assert.deepEqual(await capRes, { ok: true, target, capabilities: caps });

  // Repeatable captures: second observation checks consistency, and a second capture succeeds.
  const capOp = { op: 'window.capture', ...target } as const;
  const plan = { width: 32, height: 20, masks: [{ x: 5, y: 0, width: 8, height: 3 }] };
  const planResult = { ok: true, target, capturePlan: plan } as const;
  const firstShot = d.request(capOp);
  assert.deepEqual(await poll, { id: 2, request: capOp });
  poll = d.next({ id: 2, result: planResult });
  assert.deepEqual(await poll, { id: 3, request: capOp });
  poll = d.next({ id: 3, result: planResult });
  assert.deepEqual(await firstShot, { ok: true, target, image: { mimeType: 'image/png', data } });

  const secondShot = d.request(capOp);
  assert.deepEqual(await poll, { id: 4, request: capOp });
  poll = d.next({ id: 4, result: planResult });
  assert.deepEqual(await poll, { id: 5, request: capOp });
  poll = d.next({ id: 5, result: { ...planResult, capturePlan: { ...plan, masks: [] } } });
  assert.deepEqual(await secondShot, { ok: false, error: 'stale_target' });
  assert.equal(captures, 2);

  // Frame timing.
  const sampleOp = { ...target, op: 'performance.sample' } as const;
  const timing = { intervals: 12, elapsedMs: 210, longestMs: 34, over32Ms: 1 } as const;
  const sampleRes = d.request(sampleOp);
  assert.deepEqual(await poll, { id: 6, request: sampleOp });
  poll = d.next({ id: 6, result: { ok: true, target, timing } });
  assert.deepEqual(await sampleRes, { ok: true, target, timing });

  // Plugin switch passes choice in request payload and verifies the reply matches.
  const choice = { id: 'whiteboard', enabled: false } as const;
  const applyOp = { op: 'plugins.apply', ...target, plugin: choice } as const;
  const applyRes = d.request(applyOp);
  assert.deepEqual(await poll, { id: 7, request: applyOp });
  poll = d.next({ id: 7, result: { ok: true, target, pluginSwitch: choice } });
  assert.deepEqual(await applyRes, { ok: true, target, pluginSwitch: choice });

  // Sidebar show works without a separate claimAction IPC.
  const sidebarOp = { op: 'sidebar.show', ...target } as const;
  const sidebarRes = d.request(sidebarOp);
  assert.deepEqual(await poll, { id: 8, request: sidebarOp });
  poll = d.next({ id: 8, result: { ok: true, target, sidebar: { open: true, changed: true } } });
  assert.deepEqual(await sidebarRes, { ok: true, target, sidebar: { open: true, changed: true } });

  // Pane activity and plugins list work under the same single confirmation.
  const actOp = { op: 'panes.activity', ...target } as const;
  const actRes = d.request(actOp);
  assert.deepEqual(await poll, { id: 9, request: actOp });
  const activity = [{ index: 0, kind: 'editor' as const, dirty: true }];
  poll = d.next({ id: 9, result: { ok: true, target, activity } });
  assert.deepEqual(await actRes, { ok: true, target, activity });

  const listPluginsOp = { op: 'plugins.list', ...target } as const;
  const listPluginsRes = d.request(listPluginsOp);
  assert.deepEqual(await poll, { id: 10, request: listPluginsOp });
  const plugins = [{ id: 'git', enabled: false, suspended: false, switchable: true }];
  poll = d.next({ id: 10, result: { ok: true, target, plugins } });
  assert.deepEqual(await listPluginsRes, { ok: true, target, plugins });

  d.stop();
  assert.equal(await poll, null);
});

test('a paired screenshot is discarded when the session changes during capture', async () => {
  const d = new LayoutDelegation(() => {});
  let live = true;
  let images = 0;
  d.offer({
    kind: 'paired',
    current: () => live,
    capture: async () => {
      images++;
      return 'iVBORw0KGgoAAA==';
    },
  });
  const op = { op: 'window.capture', ...target };
  const result = { ok: true, target, capturePlan: { width: 32, height: 20, masks: [] as [] } } as const;
  assert.equal(await d.allow(async () => true), true);
  const first = d.next(null);
  const pending = d.request(op);
  assert.equal((await first)?.id, 1);
  const second = d.next({ id: 1, result });
  assert.equal((await second)?.id, 2);
  live = false;
  const waiting = d.next({ id: 2, result });
  assert.deepEqual(await pending, { ok: false, error: 'unavailable' });
  assert.equal(await waiting, null);
  assert.equal(images, 1);
});

test('strict schemas reject malformed plugin switches, captures, timings, activity and plugin replies', () => {
  const plan = { width: 32, height: 20, masks: [{ x: 30, y: 0, width: 8, height: 3 }] };
  assert.equal(decodeSpecParams(desktopEndpoints.next, { id: 1, result: { ok: true, target, capturePlan: plan } }).ok, false);
  assert.equal(
    decodeSpecParams(desktopEndpoints.next, {
      id: 1,
      result: { ok: true, target, image: { mimeType: 'image/png', data: 'iVBORw0KGgoAAA==' } },
    }).ok,
    false,
  );
  const timing = { intervals: 12, elapsedMs: 210, longestMs: 34, over32Ms: 1 };
  for (const extra of [{ frames: [] }, { elapsedMs: 1501 }, { over32Ms: 13 }, { intervals: 13 }, { longestMs: 211 }]) {
    assert.equal(
      decodeSpecParams(desktopEndpoints.next, { id: 1, result: { ok: true, target, timing: { ...timing, ...extra } } }).ok,
      false,
    );
  }
  const row = { index: 0, kind: 'editor', dirty: true };
  for (const activity of [[row, row], [{ ...row, path: 'private' }], [{ ...row, status: 'live' }]])
    assert.equal(decodeSpecParams(desktopEndpoints.next, { id: 1, result: { ok: true, target, activity } }).ok, false);
  const plugin = { id: 'git', enabled: false, suspended: false, switchable: true };
  assert.equal(decodeSpecParams(desktopEndpoints.next, { id: 1, result: { ok: true, target, plugins: [plugin, plugin] } }).ok, false);
  assert.equal(
    decodeSpecParams(desktopEndpoints.next, { id: 1, result: { ok: true, target, plugins: [{ ...plugin, path: 'private' }] } }).ok,
    false,
  );
});

test('plugins.apply rejects mismatched renderer reply', async () => {
  const d = new LayoutDelegation(() => {});
  d.offer({ kind: 'local', current: () => true });
  assert.equal(await d.allow(async () => true), true);
  const next = d.next(null);
  const op = { op: 'plugins.apply', ...target, plugin: { id: 'whiteboard', enabled: false } } as const;
  assert.deepEqual(await d.request({ op: 'plugins.apply', ...target, plugin: { id: 'gui', enabled: null } }), {
    ok: false,
    error: 'invalid_request',
  });
  const res = d.request(op);
  const job = await next;
  assert.ok(job);
  const waiting = d.next({ id: job.id, result: { ok: true, target, pluginSwitch: { id: 'whiteboard', enabled: true } } });
  assert.deepEqual(await res, unavailable);
  assert.equal(await waiting, null);
});

test('bounds audit entries to state transitions and a close summary regardless of request count', async () => {
  const log: string[] = [];
  const d = new LayoutDelegation((v) => log.push(v));

  // Many pre-approval requests must not flood the audit ring.
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(await d.request(list), { ok: false, error: 'forbidden' });
  }
  assert.deepEqual(log, []);

  // Binding without capture capability so window.capture is denied while window.list succeeds.
  d.offer({ kind: 'local', current: () => true });
  assert.equal(await d.allow(async () => true), true);
  assert.deepEqual(log, ['allowed']);

  let poll = d.next(null);
  for (let i = 0; i < 120; i++) {
    const req = d.request(list);
    const job = await poll;
    assert.ok(job);
    poll = d.next({ id: job.id, result: { ok: true, windows: [target] } });
    assert.deepEqual(await req, listed);
  }
  for (let i = 0; i < 30; i++) {
    assert.deepEqual(await d.request({ op: 'window.capture', ...target }), { ok: false, error: 'forbidden' });
  }
  // Still only the state transition entry during the live session.
  assert.deepEqual(log, ['allowed']);

  d.stop();
  assert.equal(await poll, null);
  assert.ok(log.length <= 3, `expected bounded audit entries, got ${log.length}: ${JSON.stringify(log)}`);
  assert.deepEqual(log, ['allowed', 'summary denied=50 window.capture.denied=30 window.list.ok=120', 'closed']);
});
