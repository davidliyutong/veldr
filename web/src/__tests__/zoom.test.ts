// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The page runs in the desktop app: its shell zooms the windows to the setting.
vi.mock('../host/desktop/bridge', () => ({
  readDesktopShell: () => ({
    onCommand: () => () => {},
    pathForFile: () => '',
    onOpenFolders: () => () => {},
    setDisabledCommands: () => {},
  }),
}));
vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useSettings } from '../settings';
import { useKeys } from '../commands/keybindings';
import { useStore } from '../state/store';
import { commandEnabled, handleKey, runCommand } from '../commands/keymap';
import '../commands/commands';
import { currentZoom, registerPaneZoom, zoomStep, ZOOM_LEVELS } from '../zoom';
import { fakeSettingsApi } from './fakeSettings';
import { FakeHub, settle } from './fakeTerms';

describe('zoom levels', () => {
  it('steps through the levels browsers use and stops at the ends', () => {
    expect(zoomStep(100, 1)).toBe(110);
    expect(zoomStep(100, -1)).toBe(90);
    expect(zoomStep(110, 1)).toBe(125);
    expect(zoomStep(67, -1)).toBe(50);
    // A zoom typed in the settings goes to the nearest level that way.
    expect(zoomStep(105, 1)).toBe(110);
    expect(zoomStep(105, -1)).toBe(100);
    expect(zoomStep(300, 1)).toBe(300);
    expect(zoomStep(50, -1)).toBe(50);
    expect(ZOOM_LEVELS).toContain(100);
  });
});

describe('the zoom commands', () => {
  const requests: Array<{ method?: string; url: string; body?: unknown }> = [];
  const zoomTo = (v: number) =>
    useSettings.setState({
      values: { ...useSettings.getState().values, 'window.zoom': { value: v, source: v === 100 ? 'default' : 'global' } },
    });

  beforeEach(() => {
    fakeSettingsApi();
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (init?.method === 'DELETE') {
        const values = { ...useSettings.getState().values, 'window.zoom': { value: 100, source: 'default' } };
        return Promise.resolve(new Response(JSON.stringify({ values, problems: [] }), { status: 200 }));
      }
      return fetch(url, init);
    });
    useKeys.setState({
      effective: [
        { key: 'cmd+shift+equal', command: 'view.zoomIn', when: 'always' },
        { key: 'cmd+equal', command: 'view.zoomIn', when: 'always' },
        { key: 'cmd+minus', command: 'view.zoomOut', when: 'always' },
        { key: 'cmd+0', command: 'view.zoomReset', when: 'always' },
      ],
    });
    zoomTo(100);
  });
  afterEach(() => {
    requests.length = 0;
    vi.unstubAllGlobals();
  });

  it('change the setting, which the shell applies', async () => {
    runCommand('view.zoomIn');
    expect(currentZoom()).toBe(110);
    runCommand('view.zoomIn');
    expect(currentZoom()).toBe(125);
    runCommand('view.zoomOut');
    await vi.waitFor(() => expect(requests.length).toBe(3));
    expect(requests.map((r) => r.body)).toEqual([
      { key: 'window.zoom', value: 110 },
      { key: 'window.zoom', value: 125 },
      { key: 'window.zoom', value: 110 },
    ]);
    runCommand('view.zoomReset');
    await vi.waitFor(() => expect(requests.at(-1)?.method).toBe('DELETE'));
    expect(requests.at(-1)?.url).toBe('/api/settings?key=window.zoom');
    await vi.waitFor(() => expect(currentZoom()).toBe(100));
  });

  it('are enabled while they change something, never when view only', () => {
    expect(commandEnabled('view.zoomIn')).toBe(true);
    expect(commandEnabled('view.zoomOut')).toBe(true);
    expect(commandEnabled('view.zoomReset')).toBe(false);
    zoomTo(300);
    expect(commandEnabled('view.zoomIn')).toBe(false);
    expect(commandEnabled('view.zoomReset')).toBe(true);
    zoomTo(50);
    expect(commandEnabled('view.zoomOut')).toBe(false);
    useStore.setState({ viewOnly: true });
    expect(commandEnabled('view.zoomIn')).toBe(false);
    useStore.setState({ viewOnly: false });
  });

  it('take their keys from the terminal while bound, and leave them when not', () => {
    const key = (k: string, code: string, shift = false) =>
      new KeyboardEvent('keydown', { key: k, code, metaKey: true, shiftKey: shift, cancelable: true });
    // ⌘+ on a US layout is Cmd+Shift+=.
    const plus = key('+', 'Equal', true);
    expect(handleKey(plus, 'terminal')).toBe(true);
    expect(plus.defaultPrevented).toBe(true);
    expect(handleKey(key('0', 'Digit0'), 'dialog')).toBe(true);
    expect(handleKey(key('-', 'Minus'), 'vscode')).toBe(true);
    useKeys.setState({ effective: [] });
    const unbound = key('=', 'Equal');
    expect(handleKey(unbound, 'terminal')).toBe(false);
    expect(unbound.defaultPrevented).toBe(false);
  });
});

// Reset Zoom (⌘0, Ctrl+0) puts the focused pane's own zoom back first (a
// pinch's, zoom.ts), and the window's only when the pane has none; another
// pane's zoom is not the focused pane's.
describe('Reset Zoom with a pane zoomed on its own', () => {
  const requests: Array<{ method?: string; url: string }> = [];
  const offs: Array<() => void> = [];
  const zoomTo = (v: number) =>
    useSettings.setState({
      values: { ...useSettings.getState().values, 'window.zoom': { value: v, source: v === 100 ? 'default' : 'global' } },
    });
  /** A pane's element as TabView draws it, its content zoomed or not. */
  function pane(id: string) {
    const el = document.createElement('div');
    el.className = 'pane';
    el.dataset.m = 'a';
    el.dataset.pane = id;
    const content = document.createElement('div');
    el.append(content);
    document.body.append(el);
    const z = { zoomed: false, resets: 0 };
    offs.push(
      registerPaneZoom(content, {
        step: () => void (z.zoomed = true),
        zoomed: () => z.zoomed,
        reset: () => void ((z.zoomed = false), z.resets++),
      }),
    );
    return z;
  }
  const cmd0 = () => handleKey(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', metaKey: true, cancelable: true }), 'terminal');

  beforeEach(async () => {
    fakeSettingsApi();
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method, url: String(url) });
      if (init?.method === 'DELETE') {
        const values = { ...useSettings.getState().values, 'window.zoom': { value: 100, source: 'default' } };
        return Promise.resolve(new Response(JSON.stringify({ values, problems: [] }), { status: 200 }));
      }
      return fetch(url, init);
    });
    useKeys.setState({ effective: [{ key: 'cmd+0', command: 'view.zoomReset', when: 'always' }] });
    const hub = new FakeHub();
    hub.machine('a', [FakeHub.term('t1'), FakeHub.term('t2')], {
      version: 2,
      workspaces: [
        {
          id: 'w1',
          name: '',
          cwd: '/home/u',
          tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't1' }, { terminal: 't2' }] }, focused: 't1' }],
          selected: 0,
        },
      ],
      selected: 0,
    });
    hub.install().subscribe('a');
    await settle();
    useStore.setState({ machineId: 'a', viewOnly: false });
  });
  afterEach(() => {
    for (const off of offs.splice(0)) off();
    requests.length = 0;
    document.body.innerHTML = '';
    useStore.setState({ machineId: undefined, viewOnly: false });
    vi.unstubAllGlobals();
  });

  it('resets the focused pane’s own zoom, then the window’s', async () => {
    const focused = pane('t1');
    zoomTo(125);
    focused.zoomed = true;
    expect(cmd0()).toBe(true);
    expect(focused).toEqual({ zoomed: false, resets: 1 });
    expect(currentZoom()).toBe(125);
    expect(requests).toEqual([]);
    expect(cmd0()).toBe(true);
    await vi.waitFor(() => expect(requests.at(-1)?.method).toBe('DELETE'));
    expect(focused.resets).toBe(1);
  });

  it('is enabled by the focused pane’s own zoom alone, also where the window cannot zoom', () => {
    const focused = pane('t1');
    const other = pane('t2');
    zoomTo(100);
    other.zoomed = true;
    expect(commandEnabled('view.zoomReset')).toBe(false);
    focused.zoomed = true;
    expect(commandEnabled('view.zoomReset')).toBe(true);
    // A view-only page keeps its panes' own zoom.
    useStore.setState({ viewOnly: true });
    expect(commandEnabled('view.zoomReset')).toBe(true);
    runCommand('view.zoomReset');
    expect(focused.zoomed).toBe(false);
    expect(other.zoomed).toBe(true);
    expect(commandEnabled('view.zoomReset')).toBe(false);
  });
});
