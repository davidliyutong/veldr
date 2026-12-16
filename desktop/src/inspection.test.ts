import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { LayoutDelegation, layoutOptions, launchLayout, launchPluginChoice, serveLayout } from './inspection';
import { decodeEndpointParams, HOST_ENDPOINTS, endpointPermits } from '@workspace/desktop-contract';

const layoutOnly = { layout: true } as const;
const withTiming = { ...layoutOnly, timing: true } as const;
const withCapture = { ...layoutOnly, capture: true } as const;
const list = { op: 'window.list' } as const;
const target = { window: '01234567-89ab-4def-a123-456789abcdef', revision: 1 };
const read = { op: 'layout.read', ...target } as const;
const listed = { ok: true, windows: [target] } as const;
const reply = { id: 1, result: { ok: true, windows: [target] } } as const;
const unavailable = { ok: false, error: 'unavailable' };

test('launch is opt-in and main-window IPC refuses foreign input and extra layout content', () => {
  const ignore = () => assert.fail();
  assert.equal(launchLayout([], ignore), undefined);
  assert.equal(launchLayout(['--layout-stdio', '--layout-mcp'], ignore), undefined);
  for (const name of ['inspection.allow', 'inspection.offer', 'inspection.stop', 'inspection.next'] as const) {
    const ep = HOST_ENDPOINTS[name];
    assert.ok(endpointPermits(ep, 'main', 'local', 'darwin'));
    assert.equal(endpointPermits(ep, 'main', 'remote', 'darwin'), true);
    assert.equal(endpointPermits(ep, 'detached', 'local', 'darwin'), false);
  }
  const pane = { role: 'terminal', index: 0, focused: true, rect: null };
  const panel = { id: 'files', command: 'view.panel.files', selected: 'right' };
  const layout = { version: 5, workspace: 1, tab: 0, panes: [pane], panels: [panel], viewport: { width: 30, height: 40 } };
  const acceptable = (body: unknown) => decodeEndpointParams('inspection.next', { id: 3, result: { ok: true, target, layout: body } }).ok;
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

test('one native confirmation, no authority supplied by the caller, no second grant after denial', async () => {
  const log: string[] = [];
  const d = new LayoutDelegation((v) => log.push(v));
  assert.equal(await d.allow(async () => layoutOnly), false);
  assert.equal(await d.next(null), null);
  assert.deepEqual(await d.request(list), { ok: false, error: 'forbidden' });
  assert.ok(d.offer({ kind: 'local', current: () => true }));
  const closed = new LayoutDelegation(() => {});
  const prompted = Promise.withResolvers<void>();
  closed.offer({ kind: 'local', current: () => true });
  const pending = closed.allow(() => {
    prompted.resolve();
    return new Promise(() => {});
  });
  await prompted.promise;
  closed.stop();
  assert.equal(await pending, false);
  const prompt = Promise.withResolvers<false>();
  const granting = d.allow(() => prompt.promise);
  assert.equal(await d.allow(async () => layoutOnly), false);
  assert.deepEqual(await d.request({ ...list, user: 'private' }), { ok: false, error: 'invalid_request' });
  assert.deepEqual(await d.request(list), { ok: false, error: 'forbidden' });
  prompt.resolve(false);
  assert.equal(await granting, false);
  assert.equal(d.offer({ kind: 'local', current: () => true }), false);
  assert.equal(await d.allow(async () => layoutOnly), false);
  assert.deepEqual(await d.request(list), unavailable);
  assert.deepEqual(log, ['denied', 'denied', 'closed']);
});

test('revocation and target loss discard held replies and stale approvals', async () => {
  for (const reason of ['lost', 'expired', 'stop', 'different', 'pending', 'late']) {
    let live = true,
      now = 1;
    const d = new LayoutDelegation(
      () => {},
      () => now,
    );
    assert.ok(d.offer({ kind: 'local', current: () => live }));
    const allow = d.allow(async () => layoutOnly);
    if (reason === 'pending') {
      d.stop();
      assert.equal(await allow, false);
      continue;
    }
    assert.equal(await allow, layoutOnly);
    const first = d.next(null);
    const result = d.request(list);
    assert.deepEqual(await first, { id: 1, request: list });
    assert.deepEqual(await d.request(list), unavailable);
    if (reason === 'lost') live = false;
    if (reason === 'expired') now += 60000;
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
  await d.allow(async () => layoutOnly);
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

test('bounded JSON lines handle fragmented UTF-8 and stop the session on malformed or oversized input', { timeout: 5000 }, async () => {
  for (const bad of [Buffer.from('x'.repeat(4097)), Buffer.from('{?!}\n'), Buffer.from([255, 10])]) {
    const input = new PassThrough(),
      output = new PassThrough();
    const stopped = Promise.withResolvers<void>();
    const { session, close } = serveLayout(input, output, 'stdio', (code) => {
      if (code === 'closed') stopped.resolve();
    });
    try {
      session.offer({ kind: 'local', current: () => true });
      await session.allow(async () => layoutOnly);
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

test('a paired reader is bound to the original live encrypted session', async () => {
  const { pairedInspection } = await import('./pairedInspection');
  type Peer = NonNullable<import('./remoteRouter').RemoteSessionSnapshot['session']>;
  const peer = { mode: 'normal', encrypted: true, handshakeHash: new Uint8Array(32) } as unknown as Peer;
  let current = peer;
  const sessions = {
    snapshot: (hub: string) => (hub === 'chosen' ? { state: 'connected' as const, session: current } : { state: 'disconnected' as const }),
  };
  assert.equal(pairedInspection('other', sessions), undefined);
  for (const change of [{ mode: 'pairing' as const }, { encrypted: false }, { handshakeHash: undefined }]) {
    current = { ...peer, ...change };
    assert.equal(pairedInspection('chosen', sessions), undefined);
  }
  current = peer;
  const bound = pairedInspection('chosen', sessions)!;
  const d = new LayoutDelegation(() => {});
  assert.ok(d.offer({ kind: 'paired', current: bound }));
  assert.equal(
    await d.allow(async () => {
      current = { ...peer };
      return layoutOnly;
    }),
    false,
  );
  assert.equal(d.bound, false);
});

test('only native frame timing consent permits a sample and replies cannot substitute a layout or contain traces', async () => {
  const sample = { ...target, op: 'performance.sample' } as const;
  const timing = { intervals: 12, elapsedMs: 210, longestMs: 34, over32Ms: 1 } as const;
  const result = { ok: true, target, timing } as const;
  for (const grant of [layoutOnly, withTiming] as const) {
    const d = new LayoutDelegation(() => {});
    d.offer({ kind: 'local', current: () => true });
    assert.equal(await d.allow(async () => grant), grant);
    const next = d.next(null);
    const pending = d.request(sample);
    if (!('timing' in grant)) {
      assert.deepEqual(await pending, { ok: false, error: 'forbidden' });
      const listing = d.request(list);
      assert.deepEqual(await next, { id: 1, request: list });
      d.stop();
      assert.deepEqual(await listing, unavailable);
    } else {
      assert.deepEqual(await next, { id: 1, request: sample });
      const ready = d.next({ id: 1, result });
      assert.deepEqual(await pending, result);
      const wrong = d.request(read);
      await ready;
      await d.next({ id: 2, result });
      assert.deepEqual(await wrong, unavailable);
    }
  }
  for (const extra of [{ frames: [] }, { elapsedMs: 1501 }, { over32Ms: 13 }, { intervals: 13 }, { longestMs: 211 }]) {
    assert.equal(decodeEndpointParams('inspection.next', { id: 1, result: { ...result, timing: { ...timing, ...extra } } }).ok, false);
  }
});

test('capabilities reflect native consent even when the renderer reports more', async () => {
  const d = new LayoutDelegation(() => {});
  d.offer({ kind: 'local', current: () => true });
  assert.equal(await d.allow(async () => layoutOnly), layoutOnly);
  const request = { ...target, op: 'window.capabilities' };
  const capabilities = { 'layout.read': true, 'panes.activity': true, 'performance.sample': true, 'window.capture': true } as const;
  const result = { ok: true, target, capabilities } as const;
  const first = d.next(null);
  const response = d.request(request);
  assert.deepEqual(await first, { id: 1, request });
  const waiting = d.next({ id: 1, result });
  assert.deepEqual(await response, {
    ok: true,
    target,
    capabilities: { 'layout.read': true, 'performance.sample': false, 'window.capture': false },
  });
  assert.equal(
    decodeEndpointParams('inspection.next', { id: 1, result: { ...result, capabilities: { ...capabilities, input: true } } }).ok,
    false,
  );
  d.stop();
  assert.equal(await waiting, null);
});

test('one capture requires local consent, a matching second observation and a shell image', async () => {
  const op = { op: 'window.capture', ...target };
  const plan = { width: 32, height: 20, masks: [{ x: 5, y: 0, width: 8, height: 3 }] };
  const result = { ok: true, target, capturePlan: plan } as const;
  const data = 'iVBORw0KGgoAAA==';
  assert.equal(
    decodeEndpointParams('inspection.next', { id: 1, result: { ok: true, target, image: { mimeType: 'image/png', data } } }).ok,
    false,
  );
  assert.equal(
    decodeEndpointParams('inspection.next', {
      id: 1,
      result: { ...result, capturePlan: { ...plan, masks: [{ x: 30, y: 0, width: 8, height: 3 }] } },
    }).ok,
    false,
  );
  for (const grant of [layoutOnly, withTiming, withCapture, { ...withTiming, ...withCapture }] as const) {
    const d = new LayoutDelegation(() => {}, undefined, { capture: true });
    let captures = 0;
    d.offer({
      kind: 'local',
      current: () => true,
      capture: async () => {
        captures++;
        return data;
      },
    });
    assert.equal(await d.allow(async () => grant), grant);
    const next = d.next(null);
    const pending = d.request(op);
    if (!('capture' in grant)) {
      assert.deepEqual(await pending, { ok: false, error: 'forbidden' });
      assert.equal(captures, 0);
      d.stop();
      continue;
    }
    assert.deepEqual(await next, { id: 1, request: op });
    const second = d.next({ id: 1, result });
    assert.deepEqual(await second, { id: 2, request: op });
    const changed = 'timing' in grant;
    const waiting = d.next({ id: 2, result: changed ? { ...result, capturePlan: { ...plan, masks: [] } } : result });
    assert.deepEqual(
      await pending,
      changed ? { ok: false, error: 'stale_target' } : { ok: true, target, image: { mimeType: 'image/png', data } },
    );
    assert.deepEqual(await d.request(op), { ok: false, error: 'forbidden' });
    assert.equal(captures, 1);
    const query = { op: 'window.capabilities', ...target };
    const status = d.request(query);
    assert.deepEqual(await waiting, { id: 3, request: query });
    const capabilities = { 'layout.read': true, 'performance.sample': changed, 'window.capture': true } as const;
    const final = d.next({ id: 3, result: { ok: true, target, capabilities } });
    assert.deepEqual(await status, { ok: true, target, capabilities: { ...capabilities, 'window.capture': false } });
    d.stop();
    assert.equal(await final, null);
  }
});

test('a paired screenshot is discarded when the session changes during capture', async () => {
  const d = new LayoutDelegation(() => {}, undefined, { capture: true });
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
  assert.equal(await d.allow(async () => withCapture), withCapture);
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

test('a bound callback cannot grant an action missing from the launch request', async () => {
  const options = layoutOptions(['--layout-plugin-switch=gui:on']);
  assert.deepEqual(layoutOptions(['--layout-paired', '--layout-show-sidebar', '--layout-activity', '--layout-capture']), { capture: true });
  for (const grant of [withCapture, { ...layoutOnly, sidebar: true }] as const) {
    const session = new LayoutDelegation(() => {}, undefined, options);
    session.offer({ kind: 'local', current: () => true, capture: async () => 'unused', actionFocused: () => true });
    assert.equal(await session.allow(async () => grant), false);
  }
});

test('machine switch scope, inheritance and the approved operation cannot be substituted', async () => {
  const arg = '--layout-plugin-switch=gui:machine:';
  const choice = { id: 'gui', scope: 'machine' as const, enabled: false };
  assert.deepEqual(launchPluginChoice([arg + 'off']), choice);
  assert.deepEqual(launchPluginChoice([arg + 'inherit']), { ...choice, enabled: null });
  for (const args of [
    [arg + 'off', '--layout-paired'],
    [arg + 'inherit', arg + 'on'],
    ['--layout-plugin-switch=gui:inherit'],
    [arg + ''],
    [arg + 'off:gpu'],
  ])
    assert.equal(launchPluginChoice(args), undefined);
  const d = new LayoutDelegation(() => {}, Date.now, { pluginSwitch: choice });
  d.offer({ kind: 'local', current: () => true, actionFocused: () => true });
  assert.equal(
    await d.allow(async () => ({
      pluginSwitch: { id: 'gui', enabled: false },
      ...layoutOnly,
    })),
    false,
  );
});

test('the launcher cannot substitute a plugin or consume a second switch', async () => {
  const choice = { id: 'whiteboard', enabled: false };
  const grant = { ...layoutOnly, pluginSwitch: choice };
  const d = new LayoutDelegation(() => {}, Date.now, { pluginSwitch: choice });
  d.offer({ kind: 'local', current: () => true, actionFocused: () => true });
  assert.deepEqual(await d.allow(async () => grant), grant);
  const op = { op: 'plugins.apply', ...target };
  const next = d.next(null);
  assert.deepEqual(await d.request({ ...op, id: 'git' }), { ok: false, error: 'invalid_request' });
  const run = d.request(op);
  const job = await next;
  assert.ok(job);
  assert.equal(d.claimAction(job.id), true);
  const waiting = d.next({ id: job.id, result: { ok: true, target, pluginSwitch: choice } });
  assert.deepEqual(await run, { ok: true, target, pluginSwitch: choice });
  assert.deepEqual(await d.request(op), { ok: false, error: 'forbidden' });
  d.stop();
  assert.equal(await waiting, null);
  const wrong = new LayoutDelegation(() => {}, Date.now, { pluginSwitch: choice });
  wrong.offer({ kind: 'local', current: () => true, actionFocused: () => true });
  assert.equal(await wrong.allow(async () => ({ ...grant, pluginSwitch: { ...choice, enabled: true } })), false);
});

test('sidebar expansion requires separate consent and a single active foreground claim', async () => {
  const grant = { ...layoutOnly, sidebar: true } as const;
  const op = { ...target, op: 'sidebar.show' } as const;
  const d = new LayoutDelegation(() => {}, undefined, { sidebar: true });
  let focused = true;
  d.offer({ kind: 'local', current: () => true, actionFocused: () => focused });
  assert.deepEqual(await d.allow(async () => grant), grant);
  assert.equal(d.claimAction(1), false);
  const next = d.next(null);
  const result = d.request(op);
  const job = await next;
  assert.ok(job);
  focused = false;
  assert.equal(d.claimAction(job.id), false);
  focused = true;
  assert.equal(d.claimAction(job.id + 1), false);
  assert.equal(d.claimAction(job.id), true);
  assert.equal(d.claimAction(job.id), false);
  const response = { ok: true, target, sidebar: { open: true, changed: false } } as const;
  void d.next({ id: job.id, result: response });
  assert.deepEqual(await result, response);
  assert.deepEqual(await d.request(op), { ok: false, error: 'forbidden' });
  d.stop();
  const paired = new LayoutDelegation(() => {}, undefined, { sidebar: true });
  paired.offer({ kind: 'paired', current: () => true });
  assert.equal(await paired.allow(async () => grant), false);
  assert.equal(endpointPermits(HOST_ENDPOINTS['inspection.claimAction'], 'main', 'remote', 'darwin'), false);
});

test('pane activity needs a local launch opt-in and separate consent', async () => {
  const grant = { ...layoutOnly, activity: true } as const;
  const request = { ...target, op: 'panes.activity' } as const;
  for (const mode of ['ordinary', 'paired', 'declined', 'approved']) {
    const session = new LayoutDelegation(() => {}, undefined, mode === 'ordinary' ? {} : { activity: true });
    session.offer({ kind: mode === 'paired' ? 'paired' : 'local', current: () => true });
    const consent = mode === 'declined' ? layoutOnly : grant;
    const allowed = await session.allow(async () => consent);
    if (mode === 'ordinary' || mode === 'paired') {
      assert.equal(allowed, false);
      continue;
    }
    assert.deepEqual(allowed, consent);
    const poll = session.next(null);
    const response = session.request(request);
    if (mode === 'declined') {
      assert.deepEqual(await response, { ok: false, error: 'forbidden' });
    } else {
      assert.deepEqual(await poll, { id: 1, request });
      const result = { ok: true as const, target, activity: [{ index: 0, kind: 'editor' as const, dirty: true }] };
      const [row] = result.activity;
      for (const activity of [[row, row], [{ ...row, path: 'private' }], [{ ...row, status: 'live' }]])
        assert.equal(decodeEndpointParams('inspection.next', { id: 1, result: { ...result, activity } }).ok, false);
      void session.next({ id: 1, result });
      assert.deepEqual(await response, result);
    }
    session.stop();
  }
});

test('plugin status requires launch opt-in and a closed reply schema', async () => {
  const grant = { ...layoutOnly, plugins: true } as const;
  const ordinary = new LayoutDelegation(() => {});
  ordinary.offer({ kind: 'local', current: () => true });
  assert.equal(await ordinary.allow(async () => grant), false);
  ordinary.stop();
  const d = new LayoutDelegation(() => {}, undefined, { plugins: true });
  d.offer({ kind: 'paired', current: () => true });
  assert.deepEqual(await d.allow(async () => grant), grant);
  const next = d.next(null);
  const result = d.request({ ...target, op: 'plugins.list' });
  const job = await next;
  assert.ok(job);
  const plugin = { id: 'git', enabled: false, suspended: false, switchable: true };
  const accepts = (plugins: unknown[]) => decodeEndpointParams('inspection.next', { id: job.id, result: { ok: true, target, plugins } }).ok;
  assert.equal(accepts([plugin, plugin]), false);
  assert.equal(accepts([{ ...plugin, path: 'private' }]), false);
  const response = { ok: true, target, plugins: [plugin] } as const;
  void d.next({ id: job.id, result: { ...response, plugins: [plugin] } });
  assert.deepEqual(await result, response);
  d.stop();
});
