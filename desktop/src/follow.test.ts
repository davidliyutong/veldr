import test from 'node:test';
import assert from 'node:assert/strict';
import { bindingsOf, followHub, settingsOf, UI_SHELL_SETTINGS, type HubLink, type ShellSettings } from './follow';
import type { Binding } from './menu';

test('the bindings of the platform, well-formed ones only', () => {
  const reply = {
    effective: {
      mac: [
        { key: 'cmd+t', command: 'tab.new', when: 'terminal' },
        { key: 'cmd+x', command: 'bad command', when: 'terminal' },
        { key: 1, command: 'tab.new', when: 'terminal' },
      ],
      pc: [{ key: 'ctrl+shift+t', command: 'tab.new', when: 'terminal' }],
    },
  };
  assert.deepEqual(bindingsOf(reply, 'mac'), [{ key: 'cmd+t', command: 'tab.new', when: 'terminal' }]);
  for (const bad of [null, {}, { effective: {} }, { effective: { mac: 'x' } }]) assert.equal(bindingsOf(bad, 'mac'), undefined);
});

test('the theme, language, zoom, UI font size, material and mobile push settings, defaults for anything else', () => {
  const values = (
    theme: unknown,
    language: unknown,
    zoom?: unknown,
    uiFontSize?: unknown,
    material?: unknown,
    mobileWhenDesktop?: unknown,
  ) => ({
    values: {
      'appearance.theme': { value: theme },
      'appearance.language': { value: language },
      'window.zoom': { value: zoom },
      'appearance.uiFontSize': { value: uiFontSize },
      'window.material': { value: material },
      'notifications.mobileWhenDesktop': { value: mobileWhenDesktop },
    },
  });
  const defaults = {
    theme: 'system',
    language: 'auto',
    zoom: 1,
    uiFontSize: 13,
    material: 'opaque',
    mobileWhenDesktop: 'suppress_active',
    updates: true,
  };
  assert.deepEqual(settingsOf(values('dark', 'zh-CN', 125, 15, 'glass', 'suppress_open')), {
    theme: 'dark',
    language: 'zh-CN',
    zoom: 1.25,
    uiFontSize: 15,
    material: 'glass',
    mobileWhenDesktop: 'suppress_open',
    updates: true,
  });
  assert.deepEqual(settingsOf(values('light', 'auto')), { ...defaults, theme: 'light' });
  for (const theme of ['Dark', 'auto', 1, null, { toString: () => 'dark' }]) assert.deepEqual(settingsOf(values(theme, 3)), defaults);
  // Zooms Chromium does not take, and anything that is not a number.
  for (const zoom of [0, 10, 501, -100, '150', null, NaN, Infinity])
    assert.equal(settingsOf(values('dark', 'en', zoom))?.zoom, 1, String(zoom));
  for (const fs of [0, 10, 21, '14', null, NaN, Infinity])
    assert.equal(settingsOf(values('dark', 'en', 100, fs))?.uiFontSize, 13, String(fs));
  // A material is an id; anything else is the opaque one.
  for (const m of [1, null, '', 'glass;', 'x'.repeat(33)])
    assert.equal(settingsOf(values('dark', 'en', 100, 13, m))?.material, 'opaque', String(m));
  for (const policy of [1, null, '', 'invalid'])
    assert.equal(settingsOf(values('dark', 'en', 100, 13, 'opaque', policy))?.mobileWhenDesktop, 'suppress_active', String(policy));
  assert.equal(settingsOf(values('dark', 'en', 100, 13, 'opaque', 'always'))?.mobileWhenDesktop, 'always');
  assert.equal(settingsOf({ values: { 'notifications.updates': { value: false } } })?.updates, false);
  assert.deepEqual(settingsOf({ values: {} }), defaults);
  assert.equal(settingsOf(null), undefined);

  // If definitions are present, non-UI-owned keys are ignored even if present in values.
  assert.deepEqual(
    settingsOf({
      definitions: [
        { key: 'appearance.theme', owner: 'backend' },
        { key: 'appearance.language', owner: 'ui' },
        { key: 'window.zoom', owner: 'backend' },
      ],
      values: {
        'appearance.theme': { value: 'dark' },
        'appearance.language': { value: 'zh-CN' },
        'window.zoom': { value: 150 },
      },
    }),
    { ...defaults, language: 'zh-CN' },
  );
  assert.deepEqual(UI_SHELL_SETTINGS, [
    'appearance.theme',
    'appearance.language',
    'window.zoom',
    'appearance.uiFontSize',
    'window.material',
    'notifications.mobileWhenDesktop',
    'notifications.updates',
  ]);
});

/** A stand-in for the hub: its event channel and its API. */
function fakeHub(replies: Record<string, unknown>) {
  type On = Parameters<HubLink['channel']>[1];
  const sockets: Array<{ path: string; on: On; closed: boolean; push(m: unknown): void }> = [];
  const fetched: string[] = [];
  const hub: HubLink = {
    channel(path, on) {
      const s = {
        path,
        on,
        closed: false,
        push: (m: unknown) => on.message(JSON.stringify(m)),
      };
      sockets.push(s);
      return { close: () => (s.closed = true) };
    },
    fetch: async (path) => {
      fetched.push(path);
      return { ok: true, json: async () => replies[path] };
    },
  };
  return { hub, sockets, fetched };
}

const settle = () => new Promise((r) => setImmediate(r));

test('reads local UI-side settings and keybindings once /api/ui/ws is open, then follows UI messages only', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, sockets, fetched } = fakeHub({
    '/api/ui/settings': {
      definitions: [{ key: 'appearance.theme', owner: 'ui' }],
      values: { 'appearance.theme': { value: 'dark' } },
    },
    '/api/ui/keybindings': { commands: [], effective: { mac: [{ key: 'cmd+t', command: 'tab.new', when: 'terminal' }] } },
  });
  const got: { bindings: Binding[][]; settings: ShellSettings[] } = { bindings: [], settings: [] };
  const stop = followHub(hub, 'mac', {
    bindings: (b) => got.bindings.push(b),
    settings: (s) => got.settings.push(s),
  });
  assert.equal(sockets[0].path, '/api/ui/ws');
  assert.deepEqual(fetched, []);
  sockets[0].on.open();
  await settle();
  assert.deepEqual(fetched.sort(), ['/api/ui/keybindings', '/api/ui/settings']);
  assert.deepEqual(got.settings, [
    { theme: 'dark', language: 'auto', zoom: 1, uiFontSize: 13, material: 'opaque', mobileWhenDesktop: 'suppress_active', updates: true },
  ]);
  assert.deepEqual(got.bindings, [[{ key: 'cmd+t', command: 'tab.new', when: 'terminal' }]]);

  // A rebinding or UI settings change arrives as a push on /api/ui/ws.
  sockets[0].push({ t: 'keybindings', effective: { mac: [{ key: 'cmd+shift+t', command: 'tab.new', when: 'terminal' }], pc: [] } });
  sockets[0].push({ t: 'ui.settings', values: { 'appearance.language': { value: 'zh-CN' }, 'window.zoom': { value: 90 } } });
  // Backend-side events (including legacy combined 'settings' and 'machines') are ignored.
  sockets[0].push({ t: 'settings', values: { 'appearance.theme': { value: 'light' } } });
  sockets[0].push({ t: 'machines', list: [] });
  sockets[0].on.message('not json');
  sockets[0].on.message(new Uint8Array([1]));
  assert.deepEqual(got.bindings.at(-1), [{ key: 'cmd+shift+t', command: 'tab.new', when: 'terminal' }]);
  assert.deepEqual(got.settings.at(-1), {
    theme: 'system',
    language: 'zh-CN',
    zoom: 0.9,
    uiFontSize: 13,
    material: 'opaque',
    mobileWhenDesktop: 'suppress_active',
    updates: true,
  });
  assert.equal(got.settings.length, 2);
  assert.equal(got.bindings.length, 2);

  stop();
  assert.ok(sockets[0].closed);
  sockets[0].on.close();
  t.mock.timers.tick(600);
  await settle();
  assert.equal(sockets.length, 1, 'no reconnection after stop');
});

test('reconnects once and ignores initial reads superseded by a push, close or stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, sockets } = fakeHub({
    '/api/ui/settings': { values: { 'appearance.theme': { value: 'dark' } } },
    '/api/ui/keybindings': { effective: { mac: [] } },
  });
  const seen: string[] = [];
  const stop = followHub(hub, 'mac', { bindings: () => seen.push('keys'), settings: (s) => seen.push(s.theme) });
  sockets[0].on.open();
  await Promise.resolve(); // Fetch has completed, JSON decoding is pending.
  sockets[0].on.close();
  sockets[0].on.close();
  t.mock.timers.tick(1500);
  assert.equal(sockets.length, 2);
  sockets[1].on.open();
  await Promise.resolve();
  sockets[1].push({ t: 'ui.settings', values: { 'appearance.theme': { value: 'light' } } });
  sockets[0].push({ t: 'keybindings', effective: { mac: [] } });
  await settle();
  assert.deepEqual(seen, ['light', 'keys']);

  sockets[1].on.close();
  t.mock.timers.tick(2500);
  sockets[2].on.open();
  await Promise.resolve();
  stop();
  await settle();
  assert.deepEqual(seen, ['light', 'keys']);
});
