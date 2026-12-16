import { expect, it, vi } from 'vitest';
import { windowInspector, type BoundWindow } from '../../workbench/inspection';
import { parseLayout } from '../../core/layout';

function source(): BoundWindow {
  const layout = parseLayout({
    version: 2,
    selected: 0,
    workspaces: [
      {
        id: 'myworkspace',
        name: 'private-title',
        cwd: '/private-path',
        selected: 0,
        tabs: [{ root: { terminal: 't123', name: 'private' }, focused: 't123' }],
      },
    ],
  });
  return {
    identity: { client: 'desktop', deviceClass: 'desktop', user: 'private-user' },
    machine: 'local',
    version: 4,
    layout,
    tab: 0,
    panels: [{ id: 'example', command: 'view.panel.example' }],
    measure: (_, keys) => ({ width: 960, height: 540, panes: keys.map(() => null) }),
  };
}
const list = { op: 'window.list' };
function target(i: ReturnType<typeof windowInspector>) {
  const result = i.request(list);
  if (!result.ok || !('windows' in result)) throw new Error('listing failed');
  return { op: 'layout.read', ...result.windows[0] };
}

it('omits contents and identities and invalidates a target on layout, focus, identity or window replacement', () => {
  let state = source();
  const inspector = windowInspector(() => state);
  const first = target(inspector);
  const result = inspector.request(first);
  expect(result).toMatchObject({
    ok: true,
    layout: { workspace: 0, tab: 0, panes: [{ index: 0, role: 'terminal', focused: true }], panels: state.panels },
  });
  expect(JSON.stringify(result)).not.toMatch(/private|myworkspace|t123|local/);
  expect(windowInspector(() => source()).request(first)).toEqual({ ok: false, error: 'stale_target' });
  for (const change of [{ version: 5 }, { tab: 1 }, { identity: source().identity }, { layout: source().layout }, { panels: [] }]) {
    const ref = target(inspector);
    state = { ...state, ...change };
    expect(inspector.request(ref)).toEqual({ ok: false, error: 'stale_target' });
  }
  const last = target(inspector);
  inspector.invalidate();
  expect(inspector.request({ ...last, revision: last.revision + 1 })).toEqual({ ok: false, error: 'stale_target' });
  expect(inspector.request(last)).toEqual({ ok: false, error: 'stale_target' });
});

it('identifies visible registered views without exposing instance data or unknown layout values', () => {
  const state = source();
  const tab = state.layout.workspaces[0].tabs[0];
  tab.root = { view: { id: 'private-instance', plugin: 'files', kind: 'editor', path: '/private' } };
  const provider = { id: 'files', paneViews: { editor: {} } };
  state.providers = [provider];
  state.measure = () => ({ width: 800, height: 500, panes: [{ x: 0, y: 0, width: 400, height: 300 }] });
  const inspector = windowInspector(() => state);
  const first = target(inspector);
  const found = inspector.request(first);
  expect(found).toMatchObject({ layout: { panes: [{ role: 'plugin', view: { plugin: 'files', kind: 'editor' } }] } });
  expect(JSON.stringify(found)).not.toContain('private');
  state.providers = [{ ...provider }];
  expect(inspector.request(first)).toEqual({ ok: false, error: 'stale_target' });
  const replacement = target(inspector);
  state.providers = [];
  expect(inspector.request(replacement)).toEqual({ ok: false, error: 'stale_target' });
  expect(JSON.stringify(inspector.request(target(inspector)))).not.toContain('editor');
  state.providers = [provider];
  tab.root = { view: { id: 'private-instance', plugin: 'files', kind: 'constructor' } };
  expect(JSON.stringify(inspector.request(target(inspector)))).not.toContain('constructor');
  tab.root = { view: { id: 'private-instance', plugin: 'files', kind: 'editor' } };
  state.measure = () => ({ width: 800, height: 500, panes: [null] });
  expect(JSON.stringify(inspector.request(target(inspector)))).not.toContain('editor');
});

it('checks the pin of the panel instance in a pane separately from the sidebar', () => {
  const state = source();
  state.layout.workspaces[0].tabs[0].root = { view: { id: 'private', plugin: 'tools', kind: 'panel', panel: 'example' } };
  state.providers = [{ id: 'tools', panels: state.panels }];
  const rect = { x: 0, y: 0, width: 400, height: 300 };
  state.measure = () => ({ width: 800, height: 500, panes: [{ ...rect, keyboardFocus: true }] });
  state.right = 'example';
  state.measurePanel = () => rect;
  const inspector = windowInspector(() => state);
  const first = target(inspector);
  expect(inspector.request(first)).toMatchObject({ layout: { panes: [{ view: { plugin: 'tools', kind: 'panel', panel: 'example' } }] } });
  for (const outside of [{ m: 'other' }, { m: 'local', ws: 'elsewhere' }]) {
    state.panelTarget = (_, instance) => (instance === 'view:private' ? outside : { m: 'local' });
    expect(inspector.request(first)).toEqual({ ok: false, error: 'stale_target' });
    const reply = inspector.request(target(inspector));
    expect(reply).toMatchObject({ layout: { keyboardFocus: null, panes: [{ rect: null }], panels: [{ id: 'example', rect }] } });
    expect(JSON.stringify(reply)).not.toMatch(/private|tools|elsewhere|other/);
  }
});

it('separates keyboard focus from the selected pane and retires a revision when focus moves', () => {
  const rect = { x: 1, y: 2, width: 100, height: 150 };
  let pane = true;
  let panel = false;
  const state: BoundWindow = {
    ...source(),
    bottom: 'example',
    measure: () => ({ width: 900, height: 600, panes: [{ ...rect, keyboardFocus: pane }] }),
    measurePanel: () => ({ ...rect, keyboardFocus: panel }),
  };
  const inspector = windowInspector(() => state);
  const original = target(inspector);
  expect(inspector.request(original)).toMatchObject({ layout: { keyboardFocus: { pane: 0 } } });
  pane = false;
  panel = true;
  expect(inspector.request(original)).toEqual({ ok: false, error: 'stale_target' });
  const second = target(inspector);
  expect(inspector.request(second)).toMatchObject({ layout: { keyboardFocus: { panel: 'example' }, panes: [{ focused: true }] } });
  pane = true;
  expect(inspector.request(second)).toEqual({ ok: false, error: 'stale_target' });
  expect(inspector.request(target(inspector))).toMatchObject({ layout: { keyboardFocus: null } });
  pane = false;
  state.panelTarget = () => ({ m: 'outside' });
  expect(inspector.request(target(inspector))).toMatchObject({ layout: { keyboardFocus: null } });
});

it('tracks right and bottom selections even when the geometry is unchanged and omits inactive panels', () => {
  let state: BoundWindow = { ...source(), right: 'example', bottom: 'private-id' };
  const session = windowInspector(() => state);
  const ref = target(session);
  const result = session.request(ref);
  expect(result).toMatchObject({ layout: { panels: [{ id: 'example', selected: 'right' }] } });
  expect(JSON.stringify(result)).not.toContain('private-id');
  state = { ...state, right: undefined, bottom: 'example' };
  expect(session.request(ref)).toEqual({ ok: false, error: 'stale_target' });
  expect(session.request(target(session))).toMatchObject({ layout: { panels: [{ id: 'example', selected: 'bottom' }] } });
  state = { ...state, panels: [...state.panels, ...state.panels] };
  expect(session.request(list)).toEqual({ ok: false, error: 'unavailable' });
});

it('measures only selected panels and invalidates a listing on a panel-only resize or cover', () => {
  let width = 321.4;
  const measurePanel = vi.fn(() => (width ? { x: 10.2, y: 11.8, width, height: 240, text: 'private' } : null));
  const state: BoundWindow = { ...source(), panels: [{ id: 'example' }, { id: 'hidden' }], right: 'example', measurePanel };
  const session = windowInspector(() => state);
  const first = target(session);
  const reply = session.request(first);
  expect(reply).toMatchObject({
    layout: {
      panels: [
        { id: 'example', selected: 'right', rect: { x: 10, y: 12, width: 321, height: 240 } },
        { id: 'hidden', selected: null, rect: null },
      ],
    },
  });
  expect(measurePanel.mock.calls).toEqual([
    ['right', 'example', 'myworkspace'],
    ['right', 'example', 'myworkspace'],
  ]);
  expect(JSON.stringify(reply)).not.toContain('private');
  width = 401;
  expect(session.request(first)).toEqual({ ok: false, error: 'stale_target' });
  const resized = target(session);
  width = 0;
  expect(session.request(resized)).toEqual({ ok: false, error: 'stale_target' });
  expect(session.request(target(session))).toMatchObject({
    layout: {
      panels: [
        { id: 'example', selected: 'right', rect: null },
        { id: 'hidden', rect: null },
      ],
    },
  });
  width = Infinity;
  expect(session.request(list)).toEqual({ ok: false, error: 'unavailable' });
});

it('never measures or names another machine or workspace pinned to a selected panel', () => {
  const measurePanel = vi.fn(() => ({ x: 10, y: 12, width: 300, height: 200 }));
  for (const pin of [{ m: 'private-machine' }, { m: 'local', ws: 'private-workspace' }]) {
    const state: BoundWindow = { ...source(), bottom: 'example', panelTarget: () => pin, measurePanel };
    const session = windowInspector(() => state);
    const reply = session.request(target(session));
    expect(reply).toMatchObject({ layout: { panels: [{ id: 'example', selected: 'bottom', rect: null }] } });
    expect(JSON.stringify(reply)).not.toContain('private');
  }
  expect(measurePanel).not.toHaveBeenCalled();
});

it('rejects a new transport or device before listing and delivery', () => {
  const s = source();
  for (const denied of [{ client: 'remote' as const }, { deviceClass: 'mobile' as const }]) {
    let state = s;
    const i = windowInspector(() => state);
    const req = target(i);
    state = { ...s, identity: { ...s.identity, ...denied } };
    for (const call of [list, req]) expect(i.request(call)).toEqual({ ok: false, error: 'forbidden' });
    state = s;
    expect(i.request(req)).toEqual({ ok: false, error: 'stale_target' });
  }
});

it('rejects caller-supplied authority, missing windows, expired grants and writes', () => {
  let clock = 0;
  const s = source();
  const i = windowInspector(
    () => s,
    () => clock,
  );
  for (const input of [{ ...list, admin: true }, { op: 'input' }, { ...target(i), machine: 'elsewhere' }, { op: 'layout.read' }])
    expect(i.request(input)).toEqual({ ok: false, error: 'invalid_request' });
  expect(windowInspector(() => undefined).request(list)).toEqual({ ok: false, error: 'unavailable' });
  clock = 60_000;
  expect(i.request(list)).toEqual({ ok: false, error: 'expired' });
  const other = windowInspector(() => s);
  other.revoke();
  expect(other.request(list)).toEqual({ ok: false, error: 'expired' });
});

it('measures only authorized fixed rectangles and retires a target when geometry changes', () => {
  const original = source();
  const rect = { x: 10.4, y: 4.8, width: 300, height: 150, title: 'private' };
  const raw = { width: 960, height: 540, panes: [rect], label: 'private' };
  let measurements = 0;
  let state = {
    ...original,
    measure: () => {
      measurements++;
      return raw;
    },
  };
  const session = windowInspector(() => state);
  const first = target(session);
  const result = session.request(first);
  expect(result).toMatchObject({
    ok: true,
    layout: { viewport: { width: 960, height: 540 }, panes: [{ rect: { x: 10, y: 5, width: 300, height: 150 } }] },
  });
  expect(JSON.stringify(result)).not.toMatch(/private|myworkspace|t123|local/);
  rect.width = 268;
  expect(session.request(first)).toEqual({ ok: false, error: 'stale_target' });
  const next = target(session);
  rect.x = Number.NaN;
  expect(session.request(next)).toEqual({ ok: false, error: 'unavailable' });
  rect.x = 10;
  expect(session.request(next)).toEqual({ ok: false, error: 'stale_target' });
  const before = measurements;
  state = { ...state, identity: { ...state.identity, deviceClass: 'mobile' } };
  expect(session.request(list)).toEqual({ ok: false, error: 'forbidden' });
  expect(measurements).toBe(before);
});

it('a paired window requires a named desktop session and stays isolated from the fixture', () => {
  const local = source();
  const paired = { ...local, paired: true, identity: { ...local.identity, client: 'remote' as const } };
  expect(windowInspector(() => paired).request(list)).toMatchObject({ ok: true });
  for (const state of [
    { ...paired, paired: false },
    { ...paired, identity: local.identity },
    { ...paired, identity: { ...paired.identity, user: null } },
    { ...paired, identity: { ...paired.identity, deviceClass: 'mobile' as const } },
  ])
    expect(windowInspector(() => state).request(list)).toEqual({ ok: false, error: 'forbidden' });
});

it('rechecks plugin switch eligibility after claiming and refuses a replaced target', async () => {
  const signal = new AbortController().signal;
  const apply = vi.fn(async () => true);
  const state = { ...source(), prepareSwitch: () => apply };
  const inspector = windowInspector(() => state);
  const job = { ...target(inspector), op: 'plugins.apply' } as const;
  const grant = { layout: true, pluginSwitch: { id: 'whiteboard', enabled: false } } as const;
  expect(await inspector.inspect(job, { layout: true }, signal, async () => true)).toEqual({ ok: false, error: 'forbidden' });
  expect(
    await inspector.inspect(job, grant, signal, async () => {
      inspector.invalidate();
      return true;
    }),
  ).toEqual({ ok: false, error: 'stale_target' });
  expect(apply).not.toHaveBeenCalled();
  apply.mockResolvedValue(false);
  const replacement = vi.fn(async () => true);
  const rebound = { ...target(inspector), op: 'plugins.apply' } as const;
  const result = await inspector.inspect(rebound, grant, signal, async () => {
    state.prepareSwitch = () => replacement;
    return true;
  });
  expect(result).toEqual({ ok: false, error: 'unavailable' });
  expect(apply).toHaveBeenCalledOnce();
  expect(replacement).not.toHaveBeenCalled();
  let next: ReturnType<typeof target> | undefined;
  replacement.mockImplementationOnce(async () => {
    inspector.invalidate();
    next = target(inspector);
    return true;
  });
  expect(await inspector.inspect({ ...target(inspector), op: 'plugins.apply' }, grant, signal, async () => true)).toMatchObject({
    ok: true,
  });
  expect(inspector.request(next)).toMatchObject({ ok: true });
});

it('only computes local masking coordinates for an approved capture at the current revision', async () => {
  const plan = { width: 120, height: 80, masks: [] };
  const capturePlan = vi.fn(() => plan);
  const state = { ...source(), capturePlan };
  const inspector = windowInspector(() => state);
  const signal = new AbortController().signal;
  const job = { ...target(inspector), op: 'window.capture' } as const;
  const query = { ...job, op: 'window.capabilities' } as const;
  expect(await inspector.inspect(query, { layout: true, capture: true }, signal)).toMatchObject({
    ok: true,
    capabilities: { 'layout.read': true, 'performance.sample': false, 'window.capture': true },
  });
  expect(await inspector.inspect(job, { layout: true, timing: true }, signal)).toEqual({ ok: false, error: 'forbidden' });
  expect(capturePlan).not.toHaveBeenCalled();
  expect(await inspector.inspect(job, { layout: true, capture: true }, signal)).toMatchObject({ ok: true, capturePlan: plan });
  inspector.invalidate();
  expect(await inspector.inspect(job, { layout: true, capture: true }, signal)).toEqual({ ok: false, error: 'stale_target' });
  expect(await inspector.inspect(query, { layout: true, capture: true }, signal)).toEqual({ ok: false, error: 'stale_target' });
  expect(capturePlan).toHaveBeenCalledTimes(1);
});

it('samples only an approved stable window and releases the scheduled frame on revocation', async () => {
  const state = source();
  const inspector = windowInspector(() => state);
  const sample = { ...target(inspector), op: 'performance.sample' } as const;
  const controller = new AbortController();
  let frame: FrameRequestCallback | undefined;
  const tick = (time: number) => {
    const callback = frame!;
    frame = undefined;
    callback(time);
  };
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frame = cb;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    frame = undefined;
  });
  try {
    expect(await inspector.inspect(sample, { layout: true }, controller.signal)).toEqual({ ok: false, error: 'forbidden' });
    expect(frame).toBeUndefined();
    const answer = inspector.inspect(sample, { layout: true, timing: true }, controller.signal);
    for (let n = 0; n <= 12; n++) tick(1000 + n * 16 + (n > 5 ? 24 : 0));
    expect(await answer).toEqual({
      ok: true,
      target: { window: sample.window, revision: sample.revision },
      timing: { intervals: 12, elapsedMs: 216, longestMs: 40, over32Ms: 1 },
    });
    const stale = inspector.inspect(sample, { layout: true, timing: true }, controller.signal);
    inspector.invalidate();
    for (let n = 0; n <= 12; n++) tick(n * 16);
    expect(await stale).toEqual({ ok: false, error: 'stale_target' });
    const stopped = inspector.inspect(
      { ...target(inspector), op: 'performance.sample' },
      { layout: true, timing: true },
      controller.signal,
    );
    const late = frame!;
    controller.abort();
    late(0);
    expect(frame).toBeUndefined();
    expect(await stopped).toEqual({ ok: false, error: 'unavailable' });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('rechecks a sidebar request after the shell claim and never lets read permission change layout', async () => {
  const showSidebar = vi.fn(() => true);
  const state: BoundWindow = { ...source(), sidebarOpen: false, showSidebar };
  const session = windowInspector(() => state);
  const grant = { layout: true, sidebar: true } as const;
  const signal = new AbortController().signal;
  const job = { ...target(session), op: 'sidebar.show' } as const;
  const claim = vi.fn(async () => true);
  expect(await session.inspect(job, { layout: true }, signal, claim)).toEqual({ ok: false, error: 'forbidden' });
  expect(claim).not.toHaveBeenCalled();
  const pending = session.inspect(job, grant, signal, claim);
  session.invalidate();
  expect(await pending).toEqual({ ok: false, error: 'stale_target' });
  expect(showSidebar).not.toHaveBeenCalled();
  expect(await session.inspect({ ...target(session), op: 'sidebar.show' }, grant, signal, claim)).toMatchObject({
    ok: true,
    sidebar: { open: true, changed: true },
  });
  expect(showSidebar).toHaveBeenCalledTimes(1);
});

it('binds plugin status to independent consent and the listed revision', async () => {
  const state = source();
  const plugins = [{ id: 'files', enabled: false, suspended: false, switchable: true }];
  state.pluginSnapshot = vi.fn(() => plugins);
  const session = windowInspector(() => state);
  const job = { ...target(session), op: 'plugins.list' } as const;
  const signal = new AbortController().signal;
  const grant = { layout: true, plugins: true } as const;
  expect(await session.inspect(job, { layout: true, capture: true, timing: true }, signal)).toEqual({ ok: false, error: 'forbidden' });
  expect(state.pluginSnapshot).not.toHaveBeenCalled();
  expect(await session.inspect(job, grant, signal)).toMatchObject({ ok: true, plugins });
  expect(await session.inspect({ ...job, op: 'sidebar.show' }, grant, signal)).toEqual({ ok: false, error: 'forbidden' });
  session.invalidate();
  expect(await session.inspect(job, grant, signal)).toEqual({ ok: false, error: 'stale_target' });
  expect(state.pluginSnapshot).toHaveBeenCalledTimes(1);
  state.pluginSnapshot = () => {
    session.invalidate();
    return plugins;
  };
  expect(await session.inspect({ ...target(session), op: 'plugins.list' }, grant, signal)).toEqual({ ok: false, error: 'stale_target' });
});

it('reads only visible activity after specific local consent and rejects a stale target', async () => {
  const state = source();
  const editor = { view: { plugin: 'example', kind: 'document', id: 'private-editor', path: '/private' } };
  const agent = { view: { plugin: 'example', kind: 'conversation', id: 'private-chat' } };
  const split = (a: unknown, b: unknown) => ({ split: 'horizontal', ratio: 0.5, children: [a, b] });
  state.layout.workspaces[0].tabs[0].root = split(split({ terminal: 'private-live' }, { terminal: 'hidden' }), split(editor, agent));
  state.providers = [{ id: 'example', paneViews: { document: {}, conversation: {} } }];
  const rect = { x: 0, y: 0, width: 200, height: 150 };
  state.measure = () => ({ width: 800, height: 600, panes: [rect, null, rect, rect] });
  const terminal = vi.fn(() => 'live' as const);
  state.activity = { terminal, editor: (key) => (key === 'view:private-editor' ? true : undefined), agent: () => 'blocked' };
  const inspector = windowInspector(() => state);
  const { window, revision } = target(inspector);
  const job = { op: 'panes.activity', window, revision } as const;
  const grant = { layout: true, activity: true } as const;
  const signal = new AbortController().signal;
  expect(await inspector.inspect(job, { layout: true }, signal)).toEqual({ ok: false, error: 'forbidden' });
  expect(terminal).not.toHaveBeenCalled();
  expect(await inspector.inspect(job, grant, signal)).toEqual({
    ok: true,
    target: { window, revision },
    activity: [
      { index: 0, kind: 'terminal', status: 'live' },
      { index: 2, kind: 'editor', dirty: true },
      { index: 3, kind: 'agent', status: 'waiting' },
    ],
  });
  inspector.invalidate();
  expect(await inspector.inspect(job, grant, signal)).toEqual({ ok: false, error: 'stale_target' });
  state.paired = true;
  state.identity = { ...state.identity, client: 'remote' };
  expect(await inspector.inspect({ ...target(inspector), op: 'panes.activity' }, grant, signal)).toEqual({ ok: false, error: 'forbidden' });
  expect(terminal).toHaveBeenCalledExactlyOnceWith('private-live');
});
