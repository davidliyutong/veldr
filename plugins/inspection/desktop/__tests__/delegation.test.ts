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
  revokeSharing,
  serveLayout,
  stopSharing,
  updateChannel,
  type InspectionBinding,
} from '../delegation';
import { desktopEndpoints } from '../contract';
import { installInspectionDesktop } from '../index';
import { bindRemoteSession, createDesktopPluginHost, type DesktopPluginIpc } from '../../../../desktop/src/pluginHost';
import type { RemoteSessionSnapshot } from '../../../../desktop/src/remoteRouter';
import { decodeSpecParams, decodeSpecResult, endpointPermits, inspectionPhaseMs } from '@workspace/desktop-contract';

const list = { op: 'window.list' } as const;
const target = { window: '01234567-89ab-4def-a123-456789abcdef', revision: 1 };
const read = { op: 'layout.read', ...target } as const;
const listed = { ok: true, windows: [target] } as const;
const reply = { id: 1, result: { ok: true, windows: [target] } } as const;
const unavailable = { ok: false, error: 'unavailable' };

test('sharing state transitions enforce unshared -> confirming -> sharing invariants and cross-grant isolation', () => {
  let livePaired = true;
  const local: InspectionBinding = { kind: 'local', current: () => true };
  const paired: InspectionBinding = { kind: 'paired', current: () => livePaired };
  const stale: InspectionBinding = { kind: 'local', current: () => false };
  const bogusId = Symbol('other');

  const initial = createSharingState();
  assert.deepEqual(initial, { kind: 'unshared', closed: false });
  assert.equal(beginConfirmation(initial, 1), undefined);
  assert.equal(approveSharing(initial, bogusId), undefined);
  assert.equal(updateChannel(initial, bogusId, { kind: 'idle' }), undefined);
  assert.deepEqual(revokeSharing(initial), { next: initial, changed: false });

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
  assert.equal(beginConfirmation(cleared, 1), undefined);

  // Confirm -> approve -> channel update -> revoke (recoverable) vs stop (permanent).
  const confirming = beginConfirmation(offeredPaired, 1);
  assert.ok(confirming);
  assert.equal(confirming.kind, 'confirming');
  assert.equal(confirming.grant.token, 1);
  assert.equal(confirming.grant.binding, paired);
  assert.equal(offerSharing(confirming, local), confirming);
  assert.equal(beginConfirmation(confirming, 2), undefined);
  assert.equal(updateChannel(confirming, confirming.grant.id, { kind: 'idle' }), undefined);
  // Wrong grant id cannot approve or revoke.
  assert.equal(approveSharing(confirming, bogusId), undefined);
  assert.deepEqual(revokeSharing(confirming, bogusId), { next: confirming, changed: false });

  const sharing = approveSharing(confirming, confirming.grant.id);
  assert.ok(sharing);
  assert.equal(sharing.kind, 'sharing');
  assert.equal(sharing.grant, confirming.grant);
  assert.deepEqual(sharing.channel, { kind: 'idle' });
  assert.equal(offerSharing(sharing, local), sharing);
  assert.equal(beginConfirmation(sharing, 2), undefined);
  assert.equal(approveSharing(sharing, sharing.grant.id), undefined);

  const deliver = () => {};
  // Wrong grant id cannot mutate channel.
  assert.equal(updateChannel(sharing, bogusId, { kind: 'waiting', deliver }), undefined);
  const waiting = updateChannel(sharing, sharing.grant.id, { kind: 'waiting', deliver });
  assert.ok(waiting);
  assert.deepEqual(waiting.channel, { kind: 'waiting', deliver });

  // Revoking with a live binding keeps the binding so the user can confirm again.
  const revokedLive = revokeSharing(waiting, waiting.grant.id);
  assert.equal(revokedLive.changed, true);
  assert.deepEqual(revokedLive.next, { kind: 'unshared', closed: false, binding: paired });
  assert.equal(revokedLive.grant, waiting.grant);
  assert.deepEqual(revokedLive.channel, { kind: 'waiting', deliver });

  // Revoking when binding.current() is false drops the stale binding while staying open.
  const confirming2 = beginConfirmation(revokedLive.next, 2)!;
  livePaired = false;
  const revokedDead = revokeSharing(confirming2);
  assert.equal(revokedDead.changed, true);
  assert.deepEqual(revokedDead.next, { kind: 'unshared', closed: false });
  assert.equal(revokedDead.grant, confirming2.grant);

  // Permanent stop transitions to closed: true and refuses further offers/confirmations.
  const stopped = stopSharing(waiting);
  assert.equal(stopped.changed, true);
  assert.deepEqual(stopped.next, { kind: 'unshared', closed: true });
  assert.equal(stopped.grant, waiting.grant);
  assert.deepEqual(stopped.channel, { kind: 'waiting', deliver });

  assert.equal(offerSharing(stopped.next, local), stopped.next);
  assert.equal(beginConfirmation(stopped.next, 3), undefined);
  assert.deepEqual(revokeSharing(stopped.next), { next: stopped.next, changed: false });
  assert.deepEqual(stopSharing(stopped.next), { next: stopped.next, changed: false });
});

test('launch is opt-in and main-window IPC refuses foreign input and extra layout content', () => {
  const ignore = () => assert.fail();
  assert.equal(launchLayout([], ignore), undefined);
  assert.equal(launchLayout(['--layout-stdio', '--layout-mcp'], ignore), undefined);
  for (const name of ['allow', 'offer', 'revoke', 'stop', 'next'] as const) {
    const ep = desktopEndpoints[name];
    assert.ok(ep.channel.startsWith('desktop:plugin:inspection:'));
    assert.ok(endpointPermits(ep, 'main', 'local', 'darwin'));
    assert.equal(endpointPermits(ep, 'main', 'remote', 'darwin'), true);
    assert.equal(endpointPermits(ep, 'detached', 'local', 'darwin'), false);
  }
  assert.equal('claimAction' in desktopEndpoints, false);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, { ok: true, grant: 1 }).ok, true);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, { ok: false }).ok, true);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, { ok: true, grant: 0 }).ok, false);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, { ok: false, grant: 1 }).ok, false);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, true).ok, false);
  assert.equal(decodeSpecResult(desktopEndpoints.allow, { layout: true }).ok, false);
  assert.equal(decodeSpecParams(desktopEndpoints.revoke, undefined).ok, true);
  assert.equal(decodeSpecParams(desktopEndpoints.revoke, 1).ok, true);
  assert.equal(decodeSpecParams(desktopEndpoints.revoke, 0).ok, false);
  assert.equal(decodeSpecParams(desktopEndpoints.revoke, '1').ok, false);
  assert.equal(decodeSpecParams(desktopEndpoints.next, { grant: 1, reply: null }).ok, true);
  assert.equal(decodeSpecParams(desktopEndpoints.next, { grant: 0, reply: null }).ok, false);
  assert.equal(decodeSpecParams(desktopEndpoints.next, null).ok, false);

  const pane = { role: 'terminal', index: 0, focused: true, rect: null };
  const panel = { id: 'files', command: 'view.panel.files', selected: 'right' };
  const layout = { version: 5, workspace: 1, tab: 0, panes: [pane], panels: [panel], viewport: { width: 30, height: 40 } };
  const acceptable = (body: unknown) =>
    decodeSpecParams(desktopEndpoints.next, { grant: 1, reply: { id: 3, result: { ok: true, target, layout: body } } }).ok;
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
  assert.deepEqual(await d.allow(async () => true), { ok: false });
  assert.equal(await d.next(1, null), null);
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
  assert.deepEqual(await pending, { ok: false });
  assert.equal(closed.phase, 'unshared');
  assert.equal(closed.bound, false);

  const prompt = Promise.withResolvers<boolean>();
  const granting = d.allow(() => prompt.promise);
  assert.equal(d.phase, 'confirming');
  assert.equal(d.bound, true);
  assert.deepEqual(await d.allow(async () => true), { ok: false });
  assert.deepEqual(await d.request({ ...list, user: 'private' }), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await d.request(list), { ok: false, error: 'forbidden' });
  prompt.resolve(false);
  assert.deepEqual(await granting, { ok: false });
  assert.equal(d.closed, true);
  assert.equal(d.offer({ kind: 'local', current: () => true }), false);
  assert.deepEqual(await d.allow(async () => true), { ok: false });
  assert.deepEqual(await d.request(list), unavailable);
  assert.deepEqual(log, ['summary denied=2', 'closed']);
});

test('stop, revoke and target loss discard held replies and stale approvals', async () => {
  for (const reason of ['lost', 'stop', 'revoke', 'different', 'pending', 'late'] as const) {
    let live = true;
    const d = new LayoutDelegation(() => {});
    assert.ok(d.offer({ kind: 'local', current: () => live }));
    const allow = d.allow(async () => true);
    if (reason === 'pending') {
      d.stop();
      assert.deepEqual(await allow, { ok: false });
      continue;
    }
    const granted = await allow;
    assert.deepEqual(granted, { ok: true, grant: 1 });
    assert.equal(d.phase, 'sharing');
    const first = d.next(1, null);
    const result = d.request(list);
    assert.deepEqual(await first, { id: 1, request: list });
    assert.deepEqual(await d.request(list), unavailable);
    if (reason === 'lost') live = false;
    if (reason === 'stop') d.stop();
    if (reason === 'revoke') d.revoke();
    const pending = d.next(1, { id: reason === 'different' ? 2 : 1, result: { ok: true, windows: [target] } });
    if (reason === 'late') d.stop();
    assert.deepEqual(await result, unavailable);
    assert.equal(await pending, null);
    d.stop();
  }
});

test('a different returned revision cannot satisfy a layout request', async () => {
  const d = new LayoutDelegation(() => {});
  d.offer({ kind: 'local', current: () => true });
  const granted = await d.allow(async () => true);
  assert.deepEqual(granted, { ok: true, grant: 1 });
  const first = d.next(1, null);
  const result = d.request(read);
  assert.deepEqual(await first, { id: 1, request: read });
  await d.next(1, {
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
      const granted = await session.allow(async () => true);
      assert.deepEqual(granted, { ok: true, grant: 1 });
      const next = session.next(1, null);
      const data = once(output, 'data');
      input.write('{"op":"win');
      input.write('dow.list"}\n');
      assert.deepEqual(await next, { id: 1, request: list });
      const waiting = session.next(1, { id: reply.id, result: { ok: true, windows: [target] } });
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
    assert.deepEqual(await session.allow(async () => true), { ok: true, grant: 1 });
    input.end();
    await stopped.promise;
    assert.equal(session.bound, false);
    assert.equal(session.closed, true);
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
  assert.deepEqual(
    await d.allow(async () => {
      current = { ...peer };
      return true;
    }),
    { ok: false },
  );
  assert.equal(d.bound, false);
});

test('desktop plugin host: unbound power event does not brick channel; hide/minimize/power/hub-switch/remote-end revoke recoverably; explicit stop closes permanently', async () => {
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
  let remoteAlive = true;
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
    remoteSessionAlive: () => () => remoteAlive,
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
    assert.deepEqual([...sends.keys()].sort(), ['revoke', 'stop']);
    const ctx = { window: 'main', mode: 'remote', sender: contents };
    assert.equal(handlers.get('offer')!(ctx, undefined), true);

    // 1. Unbound lock-screen / suspend must NOT brick the channel or clear the offer.
    controller.emitPowerEvent('lock-screen');
    controller.emitPowerEvent('suspend');
    assert.equal(session.closed, false);
    assert.equal(session.phase, 'unshared');
    assert.equal(audits.length, 0);

    // 2. Grant #1 succeeds, then hide revokes recoverably.
    assert.deepEqual(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 1 });
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0]?.buttons, ['Allow', 'Cancel']);
    assert.equal(prompts[0]?.defaultId, 1);
    assert.equal(prompts[0]?.cancelId, 1);
    assert.ok(prompts[0]?.detail?.includes('hub-1'));
    assert.equal(session.phase, 'sharing');

    win.emit('hide');
    assert.equal(session.phase, 'unshared');
    assert.equal(session.closed, false);
    assert.deepEqual(await session.request(list), { ok: false, error: 'forbidden' });

    // 3. Re-offer and Grant #2 succeeds after hide; minimize revokes recoverably.
    assert.equal(handlers.get('offer')!(ctx, undefined), true);
    assert.deepEqual(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 2 });
    assert.equal(session.phase, 'sharing');
    // Stale IPC revoke(1) and next({ grant: 1, reply: null }) must NOT affect Grant #2.
    sends.get('revoke')!(ctx, 1);
    assert.equal(await handlers.get('next')!(ctx, { grant: 1, reply: null }), null);
    assert.equal(session.phase, 'sharing');

    win.emit('minimize');
    assert.equal(session.phase, 'unshared');
    assert.equal(session.closed, false);

    // 4. Grant #3 succeeds; bound lock-screen revokes recoverably.
    assert.equal(handlers.get('offer')!(ctx, undefined), true);
    assert.deepEqual(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 3 });
    controller.emitPowerEvent('lock-screen');
    assert.equal(session.phase, 'unshared');
    assert.equal(session.closed, false);

    // 5. Grant #4 succeeds; unrelated remote hub end is ignored, active remote hub end revokes recoverably.
    assert.equal(handlers.get('offer')!(ctx, undefined), true);
    assert.deepEqual(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 4 });
    controller.emitRemoteHubEnd('other-hub');
    assert.equal(session.phase, 'sharing');
    remoteAlive = false;
    controller.emitRemoteHubEnd('hub-1');
    assert.equal(session.phase, 'unshared');
    assert.equal(session.closed, false);
    // Reconnect remote hub -> can re-offer and Grant #5 succeeds.
    remoteAlive = true;
    assert.equal(handlers.get('offer')!(ctx, undefined), true);
    assert.deepEqual(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 5 });

    // 6. Main hub switch revokes recoverably.
    controller.emitMainHubSwitch('local');
    assert.equal(session.phase, 'unshared');
    assert.equal(session.closed, false);

    // 7. Explicit IPC stop closes the channel permanently.
    assert.equal(handlers.get('offer')!(ctx, undefined), true);
    assert.deepEqual(await handlers.get('allow')!(ctx, { machine: 'local', workspace: 'ws1' }), { ok: true, grant: 6 });
    sends.get('stop')!(ctx, undefined);
    assert.equal(session.phase, 'unshared');
    assert.equal(session.closed, true);
    assert.equal(handlers.get('offer')!(ctx, undefined), false);
    assert.deepEqual(await session.request(list), unavailable);
    assert.ok(audits.some((e) => e.channel === 'shell:layout' && e.message === 'allowed'));
    assert.ok(audits.some((e) => e.channel === 'shell:layout' && e.message === 'revoked'));
    assert.ok(audits.some((e) => e.channel === 'shell:layout' && e.message === 'closed'));
  } finally {
    controller.dispose();
    input.destroy();
    output.destroy();
  }
});

test('cross-grant isolation: late confirm, capture, timeout, next, and revoke from Grant #1 never affect Grant #2', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [];
  const d = new LayoutDelegation((v) => log.push(v));

  // Case A: Grant #1 confirm hangs -> revoked -> Grant #2 starts & approves -> Grant #1 late confirm settles (true / false / reject).
  for (const lateOutcome of ['true', 'false', 'reject'] as const) {
    const inst = new LayoutDelegation(() => {});
    inst.offer({ kind: 'local', current: () => true });
    const prompt1 = Promise.withResolvers<boolean>();
    let signal1!: AbortSignal;
    const allow1 = inst.allow((sig) => {
      signal1 = sig;
      return prompt1.promise;
    });
    assert.equal(inst.phase, 'confirming');
    assert.equal(inst.revoke(), true);
    assert.equal(signal1.aborted, true);
    assert.deepEqual(await allow1, { ok: false });

    const granted2 = await inst.allow(async () => true);
    assert.deepEqual(granted2, { ok: true, grant: 2 });
    assert.equal(inst.phase, 'sharing');

    // Now resolve/reject Grant #1's stale prompt promise after Grant #2 is active.
    if (lateOutcome === 'true') prompt1.resolve(true);
    else if (lateOutcome === 'false') prompt1.resolve(false);
    else prompt1.reject(new Error('late dialog error'));
    await new Promise((r) => setImmediate(r));

    assert.equal(inst.phase, 'sharing', `Grant #2 must survive Grant #1 late ${lateOutcome}`);
    assert.equal(inst.closed, false);
    inst.stop();
  }

  // Case B: Grant #1 in-flight capture + request timeout + finally + stale next/revoke after Grant #2 starts.
  const capture1 = Promise.withResolvers<string | undefined>();
  const capture2 = Promise.withResolvers<string | undefined>();
  let captureCall = 0;
  d.offer({
    kind: 'local',
    current: () => true,
    capture: async () => {
      captureCall++;
      return captureCall === 1 ? await capture1.promise : await capture2.promise;
    },
  });

  const g1 = await d.allow(async () => true);
  assert.deepEqual(g1, { ok: true, grant: 1 });
  let poll1 = d.next(1, null);
  const capOp = { op: 'window.capture', ...target } as const;
  const plan = { width: 32, height: 20, masks: [] as [] };
  const planRes = { ok: true, target, capturePlan: plan } as const;
  const req1 = d.request(capOp);
  const job1 = await poll1;
  assert.ok(job1);
  // Renderer supplies capture plan -> Main enters capture1.promise while channel is 'reserved' and timeout is armed.
  poll1 = d.next(1, { id: job1.id, result: planRes });
  await new Promise((r) => setImmediate(r));

  // Revoke Grant #1 while capture1 is still hanging and Grant #1's request timeout has not yet fired!
  assert.equal(d.revoke(), true);
  assert.deepEqual(await req1, unavailable);
  assert.equal(await poll1, null);
  assert.equal(d.phase, 'unshared');
  assert.equal(d.closed, false);

  // Immediately start Grant #2 and leave Grant #2 polling and handling a request!
  const g2 = await d.allow(async () => true);
  assert.deepEqual(g2, { ok: true, grant: 2 });
  let poll2 = d.next(2, null);

  // Late Grant #1 capture resolves + stale Grant #1 next/revoke arrive + Grant #1's inspectionPhaseMs elapses.
  capture1.resolve('iVBORw0KGgoAAA==');
  assert.equal(await d.next(1, { id: job1.id, result: planRes }), null);
  assert.equal(d.revokeToken(1), false);
  await new Promise((r) => setImmediate(r));

  // Start a request on Grant #2 half-way through, then advance time past Grant #1's old deadline.
  t.mock.timers.tick(inspectionPhaseMs / 2);
  const req2 = d.request(list);
  const job2 = await poll2;
  assert.ok(job2);
  // Advance another inspectionPhaseMs/2 + 50ms: Grant #1's original timeout would have fired here,
  // while Grant #2 still has half its phase budget left!
  t.mock.timers.tick(inspectionPhaseMs / 2 + 50);
  assert.equal(d.phase, 'sharing', 'Grant #1 timeout must never revoke Grant #2');
  poll2 = d.next(2, { id: job2.id, result: { ok: true, windows: [target] } });
  assert.deepEqual(await req2, listed);

  // Explicit stop ends Grant #2 cleanly.
  d.stop();
  assert.equal(await poll2, null);
  assert.equal(d.closed, true);
  assert.ok(log.includes('revoked'));
  assert.ok(log.includes('closed'));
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
  assert.deepEqual(await d.allow(async () => true), { ok: true, grant: 1 });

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
  let poll = d.next(1, null);
  const capRes = d.request(capReq);
  assert.deepEqual(await poll, { id: 1, request: capReq });
  poll = d.next(1, { id: 1, result: { ok: true, target, capabilities: caps } });
  assert.deepEqual(await capRes, { ok: true, target, capabilities: caps });

  // Repeatable captures: second observation checks consistency, and a second capture succeeds.
  const capOp = { op: 'window.capture', ...target } as const;
  const plan = { width: 32, height: 20, masks: [{ x: 5, y: 0, width: 8, height: 3 }] };
  const planResult = { ok: true, target, capturePlan: plan } as const;
  const firstShot = d.request(capOp);
  assert.deepEqual(await poll, { id: 2, request: capOp });
  poll = d.next(1, { id: 2, result: planResult });
  assert.deepEqual(await poll, { id: 3, request: capOp });
  poll = d.next(1, { id: 3, result: planResult });
  assert.deepEqual(await firstShot, { ok: true, target, image: { mimeType: 'image/png', data } });

  const secondShot = d.request(capOp);
  assert.deepEqual(await poll, { id: 4, request: capOp });
  poll = d.next(1, { id: 4, result: planResult });
  assert.deepEqual(await poll, { id: 5, request: capOp });
  poll = d.next(1, { id: 5, result: { ...planResult, capturePlan: { ...plan, masks: [] } } });
  assert.deepEqual(await secondShot, { ok: false, error: 'stale_target' });
  assert.equal(captures, 2);

  // Frame timing.
  const sampleOp = { ...target, op: 'performance.sample' } as const;
  const timing = { intervals: 12, elapsedMs: 210, longestMs: 34, over32Ms: 1 } as const;
  const sampleRes = d.request(sampleOp);
  assert.deepEqual(await poll, { id: 6, request: sampleOp });
  poll = d.next(1, { id: 6, result: { ok: true, target, timing } });
  assert.deepEqual(await sampleRes, { ok: true, target, timing });

  // Plugin switch passes choice in request payload and verifies the reply matches.
  const choice = { id: 'whiteboard', enabled: false } as const;
  const applyOp = { op: 'plugins.apply', ...target, plugin: choice } as const;
  const applyRes = d.request(applyOp);
  assert.deepEqual(await poll, { id: 7, request: applyOp });
  poll = d.next(1, { id: 7, result: { ok: true, target, pluginSwitch: choice } });
  assert.deepEqual(await applyRes, { ok: true, target, pluginSwitch: choice });

  // Sidebar show works without a separate claimAction IPC.
  const sidebarOp = { op: 'sidebar.show', ...target } as const;
  const sidebarRes = d.request(sidebarOp);
  assert.deepEqual(await poll, { id: 8, request: sidebarOp });
  poll = d.next(1, { id: 8, result: { ok: true, target, sidebar: { open: true, changed: true } } });
  assert.deepEqual(await sidebarRes, { ok: true, target, sidebar: { open: true, changed: true } });

  // Pane activity and plugins list work under the same single confirmation.
  const actOp = { op: 'panes.activity', ...target } as const;
  const actRes = d.request(actOp);
  assert.deepEqual(await poll, { id: 9, request: actOp });
  const activity = [{ index: 0, kind: 'editor' as const, dirty: true }];
  poll = d.next(1, { id: 9, result: { ok: true, target, activity } });
  assert.deepEqual(await actRes, { ok: true, target, activity });

  const listPluginsOp = { op: 'plugins.list', ...target } as const;
  const listPluginsRes = d.request(listPluginsOp);
  assert.deepEqual(await poll, { id: 10, request: listPluginsOp });
  const plugins = [{ id: 'git', enabled: false, suspended: false, switchable: true }];
  poll = d.next(1, { id: 10, result: { ok: true, target, plugins } });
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
  assert.deepEqual(await d.allow(async () => true), { ok: true, grant: 1 });
  const first = d.next(1, null);
  const pending = d.request(op);
  assert.equal((await first)?.id, 1);
  const second = d.next(1, { id: 1, result });
  assert.equal((await second)?.id, 2);
  live = false;
  const waiting = d.next(1, { id: 2, result });
  assert.deepEqual(await pending, { ok: false, error: 'unavailable' });
  assert.equal(await waiting, null);
  assert.equal(images, 1);
});

test('strict schemas reject malformed plugin switches, captures, timings, activity and plugin replies', () => {
  const plan = { width: 32, height: 20, masks: [{ x: 30, y: 0, width: 8, height: 3 }] };
  assert.equal(
    decodeSpecParams(desktopEndpoints.next, { grant: 1, reply: { id: 1, result: { ok: true, target, capturePlan: plan } } }).ok,
    false,
  );
  assert.equal(
    decodeSpecParams(desktopEndpoints.next, {
      grant: 1,
      reply: {
        id: 1,
        result: { ok: true, target, image: { mimeType: 'image/png', data: 'iVBORw0KGgoAAA==' } },
      },
    }).ok,
    false,
  );
  const timing = { intervals: 12, elapsedMs: 210, longestMs: 34, over32Ms: 1 };
  for (const extra of [{ frames: [] }, { elapsedMs: 1501 }, { over32Ms: 13 }, { intervals: 13 }, { longestMs: 211 }]) {
    assert.equal(
      decodeSpecParams(desktopEndpoints.next, { grant: 1, reply: { id: 1, result: { ok: true, target, timing: { ...timing, ...extra } } } })
        .ok,
      false,
    );
  }
  const row = { index: 0, kind: 'editor', dirty: true };
  for (const activity of [[row, row], [{ ...row, path: 'private' }], [{ ...row, status: 'live' }]])
    assert.equal(decodeSpecParams(desktopEndpoints.next, { grant: 1, reply: { id: 1, result: { ok: true, target, activity } } }).ok, false);
  const plugin = { id: 'git', enabled: false, suspended: false, switchable: true };
  assert.equal(
    decodeSpecParams(desktopEndpoints.next, { grant: 1, reply: { id: 1, result: { ok: true, target, plugins: [plugin, plugin] } } }).ok,
    false,
  );
  assert.equal(
    decodeSpecParams(desktopEndpoints.next, {
      grant: 1,
      reply: { id: 1, result: { ok: true, target, plugins: [{ ...plugin, path: 'private' }] } },
    }).ok,
    false,
  );
});

test('plugins.apply rejects mismatched renderer reply', async () => {
  const d = new LayoutDelegation(() => {});
  d.offer({ kind: 'local', current: () => true });
  assert.deepEqual(await d.allow(async () => true), { ok: true, grant: 1 });
  const next = d.next(1, null);
  const op = { op: 'plugins.apply', ...target, plugin: { id: 'whiteboard', enabled: false } } as const;
  assert.deepEqual(await d.request({ op: 'plugins.apply', ...target, plugin: { id: 'gui', enabled: null } }), {
    ok: false,
    error: 'invalid_request',
  });
  const res = d.request(op);
  const job = await next;
  assert.ok(job);
  const waiting = d.next(1, { id: job.id, result: { ok: true, target, pluginSwitch: { id: 'whiteboard', enabled: true } } });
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
  assert.deepEqual(await d.allow(async () => true), { ok: true, grant: 1 });
  assert.deepEqual(log, ['allowed']);

  let poll = d.next(1, null);
  for (let i = 0; i < 120; i++) {
    const req = d.request(list);
    const job = await poll;
    assert.ok(job);
    poll = d.next(1, { id: job.id, result: { ok: true, windows: [target] } });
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
