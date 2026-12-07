// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Desktop native Browser views (`host().browser`), `[data-float]` occlusion,
// rAF placement coalescing, keyboard shortcuts (`browser.focusAddress`),
// DevTools, popups inheriting profile & refocusing opener, `stopped` forward
// broadcast without keepalive rebuild, and isolated VS Code native views
// (`host().vscode` + `onFocus` bridge matching).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { t } from '../i18n';
import * as L from '../term/layout';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import type { MachineState } from '../lib/machine';
import registry from '../../../spec/generated/registry.json';
import { useKeys, type Binding } from '../keybindings';
import { collectBrowserShortcuts } from '../plugins/browser/BrowserLayer';
import { besideFloat, flushNativeViews, resetNativeViews } from '../lib/nativeViews';
import { ToastList } from '../App';
import { browserMessage, forwardGranted } from '../plugins/browser/api';
import { useFrames } from '../plugins/browser/frames';
import { useWebApps } from '../plugins/browser/webApps';
import { CodeLayer, CodeSlot } from '../components/CodeLayer';
import { focusedFrame as focusedCodeFrame, resetFrames as resetCodeFrames, useFrames as useCodeFrames, windowFocused } from '../codeFrames';
import { sendingFrame } from '../lib/bridge';
import { definePlugins } from '../plugins/registry';
import { vscodePlugin } from '../plugins/vscode';
import { vscodeOn } from './fakeSettings';
import { FakeHub, settle } from './fakeTerms';
import { click, createFakeDesktopHost, fakeBrowserApi, flush, json, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

function mockRect(el: Element, x: number, y: number, width: number, height: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

let h: Harness | undefined;
let desktop: FakeDesktopHost | undefined;

beforeEach(() => {
  desktop = createFakeDesktopHost();
  desktop.install();
  useWebApps.setState({
    apps: [],
    profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }],
    rev: 1,
    loaded: true,
    deletedProfiles: {},
  });
});

afterEach(() => {
  h?.unmount();
  h = undefined;
  desktop?.uninstall();
  desktop = undefined;
  resetNativeViews();
  resetCodeFrames();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('native browser view placement, [data-float] occlusion, shortcuts, DevTools & popups', () => {
  it('places native view over its slot, hides when an intersecting [data-float] appears, and restores when clear', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    // No <webview> or <iframe> element is created in desktop native mode.
    expect(document.querySelector('webview')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://example.com/', isApp: false }]);

    const slot = h.host.querySelector<HTMLElement>('.browser-slot')!;
    mockRect(slot, 100, 80, 600, 400);
    await act(async () => flushNativeViews(document));

    expect(desktop!.browserPlaces.at(-1)).toEqual({
      viewId: 'a|p1',
      rect: { x: 100, y: 80, width: 600, height: 400 },
    });

    // A non-intersecting floating layer leaves the native view visible.
    const sideFloat = document.createElement('div');
    sideFloat.setAttribute('data-float', '');
    document.body.append(sideFloat);
    mockRect(sideFloat, 10, 10, 50, 50);
    await act(async () => flushNativeViews(document));
    expect(desktop!.browserPlaces.at(-1)).toEqual({
      viewId: 'a|p1',
      rect: { x: 100, y: 80, width: 600, height: 400 },
    });

    // An intersecting [data-float] hides the native view (`place(viewId, null)`).
    const menu = document.createElement('div');
    menu.setAttribute('data-float', '');
    document.body.append(menu);
    mockRect(menu, 150, 120, 220, 180);
    await act(async () => flushNativeViews(document));
    expect(desktop!.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: null });

    // Removing the intersecting float restores the view placement.
    menu.remove();
    sideFloat.remove();
    await act(async () => flushNativeViews(document));
    expect(desktop!.browserPlaces.at(-1)).toEqual({
      viewId: 'a|p1',
      rect: { x: 100, y: 80, width: 600, height: 400 },
    });
  });

  it('hides native view when the Ports popover (marked data-float) opens over it', async () => {
    fakeBrowserApi({
      listening: () => json({ ports: [{ port: 3000, process: 'vite', protocol: 'http' }] }),
    });
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    const slot = h.host.querySelector<HTMLElement>('.browser-slot')!;
    mockRect(slot, 100, 80, 600, 400);
    await act(async () => flushNativeViews(document));
    expect(desktop!.browserPlaces.at(-1)?.rect).toEqual({ x: 100, y: 80, width: 600, height: 400 });

    // Open Ports popover over the slot.
    await click(h.host.querySelector(`[aria-label="${t('browser.ports')}"]`));
    await flush();
    const popover = h.host.querySelector('.browser-popover')!;
    expect(popover.hasAttribute('data-float')).toBe(true);
    mockRect(popover, 380, 90, 300, 260);
    await act(async () => flushNativeViews(document));
    expect(desktop!.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: null });
  });

  it('gives way to a toast over its slot instead of hiding: a Web App opened again while Undo Close shows is placed, so it loads', async () => {
    fakeBrowserApi();
    // The toast of the tab just closed (Undo Close) is on screen for layout.undoClose seconds.
    const toastHost = document.createElement('div');
    document.body.append(toastHost);
    const toastRoot = createRoot(toastHost);
    try {
      await act(async () =>
        toastRoot.render(
          createElement(ToastList, { toasts: [{ id: 1, msg: t('closed.tab'), action: { label: t('closed.undo'), run() {} } }] }),
        ),
      );
      const toast = toastHost.querySelector<HTMLElement>('.toast')!;
      expect(toast.getAttribute('data-float')).toBe('edge');
      mockRect(toast, 460, 420, 230, 40);

      h = await mountPane(
        { app: 'console' },
        { webApps: { apps: [{ id: 'console', name: 'Console', url: 'https://console.example.com/' }], profiles: [] } },
      );
      await flush();
      expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://console.example.com/', isApp: true, app: 'console' }]);

      // The view is made on its first placement: beside the toast (above it), not hidden under it.
      const slot = h.host.querySelector<HTMLElement>('.browser-slot')!;
      mockRect(slot, 100, 80, 600, 400);
      await act(async () => flushNativeViews(document));
      expect(desktop!.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: { x: 100, y: 80, width: 600, height: 340 } });
      expect(desktop!.browserPlaces.some((p) => p.viewId === 'a|p1' && p.rect !== null)).toBe(true);

      // The toast gone, the view has its slot.
      await act(async () => toastRoot.render(createElement(ToastList, { toasts: [] })));
      await act(async () => flushNativeViews(document));
      expect(desktop!.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: { x: 100, y: 80, width: 600, height: 400 } });
    } finally {
      act(() => toastRoot.unmount());
      toastHost.remove();
    }
  });

  it('keeps the larger part of a slot beside an edge float, and hides under one that leaves less than half', () => {
    const slot = { x: 100, y: 80, width: 600, height: 400 };
    const at = (x: number, y: number, w: number, h: number) => ({ left: x, top: y, right: x + w, bottom: y + h, edge: true });
    // Not over the slot: the slot.
    expect(besideFloat(slot, at(0, 0, 50, 50))).toBe(slot);
    // A toast in the bottom right corner: what is above it.
    expect(besideFloat(slot, at(460, 420, 230, 40))).toEqual({ x: 100, y: 80, width: 600, height: 340 });
    // One down the left edge: what is right of it.
    expect(besideFloat(slot, at(100, 80, 120, 400))).toEqual({ x: 220, y: 80, width: 480, height: 400 });
    // One in the middle leaves less than half on every side.
    expect(besideFloat(slot, at(300, 200, 200, 160))).toBeNull();
  });

  it('registers <= 64 shortcuts with main process and handles browser.focusAddress from inside a webpage', async () => {
    fakeBrowserApi();
    useKeys.setState((s) => ({
      ...s,
      effective: [
        { command: 'browser.focusAddress', key: 'cmd+l', when: 'editor' },
        { command: 'browser.reload', key: 'cmd+r', when: 'terminal' },
        { command: 'invalid.chord', key: 'ctrl+b d', when: 'terminal' },
        { command: 'invalid.punct', key: 'cmd+,', when: 'always' },
      ],
    }));
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    const lastShortcuts = desktop!.browserShortcuts.at(-1) ?? [];
    expect(lastShortcuts.length).toBeLessThanOrEqual(64);
    expect(lastShortcuts).toContain('cmd+l');
    expect(lastShortcuts).toContain('cmd+r');
    // Chords and non-alphanumeric strokes that violate SHORTCUT_STROKE_RE are filtered out.
    expect(lastShortcuts).not.toContain('ctrl+b d');
    expect(lastShortcuts).not.toContain('cmd+,');

    const addr = h.host.querySelector<HTMLInputElement>('.browser-address')!;
    addr.blur();
    expect(document.activeElement).not.toBe(addr);

    await act(async () => {
      desktop!.emitShortcut({
        viewId: 'a|p1',
        stroke: 'cmd+l',
        key: 'l',
        code: 'KeyL',
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
      });
    });
    expect(document.activeElement).toBe(addr);
  });

  it("leaves a page its copy, cut, paste, select-all, undo and redo keys under the desktop app's default bindings", () => {
    // A stroke the main process intercepts never reaches the page, so these
    // must stay the page's (the Edit menu's roles on macOS, Chromium's own
    // editing keys on Windows and Linux).
    const editKeys: Record<'mac' | 'windows' | 'linux', string[]> = {
      mac: ['cmd+c', 'cmd+x', 'cmd+v', 'cmd+a', 'cmd+z', 'cmd+shift+z'],
      windows: ['ctrl+c', 'ctrl+x', 'ctrl+v', 'ctrl+a', 'ctrl+z', 'ctrl+y', 'ctrl+shift+z', 'ctrl+insert', 'shift+insert', 'shift+delete'],
      linux: ['ctrl+c', 'ctrl+x', 'ctrl+v', 'ctrl+a', 'ctrl+z', 'ctrl+y', 'ctrl+shift+z', 'ctrl+insert', 'shift+insert', 'shift+delete'],
    };
    const defaults = registry.keybindings as Record<string, Binding[]>;
    for (const [platform, keys] of Object.entries(editKeys)) {
      const strokes = collectBrowserShortcuts(defaults[platform]);
      expect(strokes.length, platform).toBeGreaterThan(0);
      for (const k of keys) expect(strokes, `${platform}: ${k}`).not.toContain(k);
    }
  });

  it('opens detached Developer Tools from the overflow menu', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://example.com/' });
    await flush();

    await click(h.host.querySelector('[data-testid="browser-more"]'));
    await click(h.host.querySelector('[data-testid="browser-devtools"]'));
    expect(desktop!.browserDevtools).toEqual(['a|p1']);
  });

  it('opens a popup tab inheriting opener profile without granting forwards, and closes + refocuses opener on popupClosed', async () => {
    fakeBrowserApi();
    h = await mountPane(
      { url: 'https://example.com/', profile: 'work' },
      { webApps: { profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }] } },
    );
    await flush();
    expect(h.layout().workspaces[0].tabs.length).toBe(2);

    await act(async () => {
      desktop!.emitPopupOpen({
        viewId: 'popup-1',
        openerViewId: 'a|p1',
        url: 'https://accounts.example.com/oauth',
        profile: 'work',
      });
    });
    await flush();

    const tabs = h.layout().workspaces[0].tabs;
    expect(tabs.length).toBe(3);
    const popupLeaf = tabs[2].root as L.PluginLeaf;
    expect(popupLeaf.view).toMatchObject({
      plugin: 'browser',
      kind: 'page',
      url: 'https://accounts.example.com/oauth',
      profile: 'work',
    });
    expect(forwardGranted('a', 443)).toBe(false);

    // Popup closes itself via window.close() -> tab closes and opener regains focus.
    await act(async () => {
      desktop!.emitPopupClosed({ viewId: 'popup-1', openerViewId: 'a|p1' });
    });
    await flush();

    expect(h.layout().workspaces[0].tabs.length).toBe(2);
    expect(h.layout().workspaces[0].selected).toBe(1);
    expect(desktop!.browserFocuses).toContain('a|p1');
  });

  it('handles stopped broadcast on native views: destroys stale view, revokes grant, and Re-forward recreates on a new local port', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      let stopped = false;
      let nextLocal = 3000;
      const calls = fakeBrowserApi({
        forwards: () =>
          json({ forwards: stopped ? [] : [{ m: 'a', port: 3000, local: nextLocal, created: '', connections: 0 }], available: true }),
        forward: () => json({ m: 'a', port: 3000, local: nextLocal, created: '', connections: 0 }),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:3000/', isApp: false }]);
      expect(desktop!.liveBrowserViews.has('a|p1')).toBe(true);
      const posts = calls.filter((c) => c.method === 'POST').length;

      stopped = true;
      await act(async () => browserMessage('', { t: 'forwards', rev: 5, stopped: [{ m: 'a', port: 3000 }] }));
      await flush();

      expect(forwardGranted('a', 3000)).toBe(false);
      expect(useFrames.getState().pages).toEqual({});
      // clearPage destroyed the native view so stateful reparent will not adopt a stale view.
      expect(desktop!.browserDestroys).toContain('a|p1');
      expect(desktop!.liveBrowserViews.has('a|p1')).toBe(false);
      expect(h.host.querySelector('[data-testid="browser-reforward"]')).not.toBeNull();

      await act(async () => void vi.advanceTimersByTime(15 * 60_000));
      await flush();
      expect(calls.filter((c) => c.method === 'POST').length).toBe(posts);

      // Clicking Re-forward allocates a new local port (41000) and calls browser.create with it.
      stopped = false;
      nextLocal = 41000;
      await click(h.host.querySelector('[data-testid="browser-reforward"]'));
      await flush();
      expect(forwardGranted('a', 3000)).toBe(true);
      expect(calls.filter((c) => c.method === 'POST').length).toBe(posts + 1);
      expect(desktop!.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'http://localhost:41000/', isApp: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys stale native view on deleted/unknown profile so "Open with default profile" creates fresh in Default partition', async () => {
    fakeBrowserApi();
    h = await mountPane(
      { url: 'https://example.com/', profile: 'work' },
      { webApps: { profiles: [{ id: 'work', name: 'Work', color: '#3b82f6' }] } },
    );
    await flush();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://example.com/', profile: 'work', isApp: false }]);
    expect(desktop!.liveBrowserViews.has('a|p1')).toBe(true);

    // Profile deleted -> clearPage destroys old partition's native view.
    await act(async () => {
      useWebApps.setState((s) => ({ ...s, profiles: [], deletedProfiles: { work: true } }));
    });
    await flush();
    expect(desktop!.browserDestroys).toContain('a|p1');
    expect(desktop!.liveBrowserViews.has('a|p1')).toBe(false);
    expect(h.host.querySelector('[data-testid="browser-deleted-profile"]')).not.toBeNull();

    // "Open with default profile" -> stateful reparent returns false, so browser.create
    // creates fresh in the Default partition (no `profile` field).
    await click(h.host.querySelector('[data-testid="browser-open-default-profile"]'));
    await flush();
    expect(desktop!.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'https://example.com/', isApp: false });
  });
});

describe('isolated VS Code native view wiring (hostCaps().isolatedVscode)', () => {
  let root: Root | undefined;
  let hostEl: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) act(() => root!.unmount());
    hostEl?.remove();
    root = undefined;
    hostEl = undefined;
  });

  it('mounts via host().vscode without iframe DOM, hides on [data-float], matches bridge focus via onFocus, and destroys on close', async () => {
    definePlugins([vscodePlugin]);
    vscodeOn();
    resetCodeFrames();
    resetNativeViews();

    const hub = new FakeHub();
    hub.machine('a', [FakeHub.term('s1')], {
      version: 2,
      workspaces: [
        {
          id: 'w1',
          name: '',
          cwd: '/work',
          tabs: [{ root: { code: { id: 'c1', folder: '/work' } }, focused: 'code:c1' }],
          selected: 0,
        },
      ],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'a', label: 'Box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    s.selectMachine('a');
    hub.model.subscribe('a');
    await settle();

    function CodeHost() {
      const layout = useTerms((st) => st.machines.a?.layout);
      const leaf = layout && L.findLeaf(layout, 'code:c1');
      return createElement(
        'div',
        null,
        leaf && L.isCodeLeaf(leaf) ? createElement(CodeSlot, { m: 'a', pane: 'code:c1', view: leaf.code }) : null,
        createElement(CodeLayer),
      );
    }

    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
    await act(async () => root!.render(createElement(CodeHost)));
    await flush();

    // Isolated VS Code mounts via host().vscode with ZERO <iframe> elements.
    expect(hostEl.querySelector('iframe')).toBeNull();
    expect(desktop!.vscodeOpens).toEqual([{ viewId: 'a|c1', machineId: 'a', folder: '/work' }]);

    const slot = hostEl.querySelector<HTMLElement>('.code-slot')!;
    mockRect(slot, 200, 60, 800, 600);
    await act(async () => flushNativeViews(document));
    expect(desktop!.vscodePlaces.at(-1)).toEqual({
      viewId: 'a|c1',
      rect: { x: 200, y: 60, width: 800, height: 600 },
    });

    // Intersecting [data-float] hides the isolated VS Code view.
    const palette = document.createElement('div');
    palette.setAttribute('data-float', '');
    document.body.append(palette);
    mockRect(palette, 300, 100, 400, 300);
    await act(async () => flushNativeViews(document));
    expect(desktop!.vscodePlaces.at(-1)).toEqual({ viewId: 'a|c1', rect: null });
    palette.remove();
    await act(async () => flushNativeViews(document));
    expect(desktop!.vscodePlaces.at(-1)?.rect).toEqual({ x: 200, y: 60, width: 800, height: 600 });

    // Focus reported by main process (`vscode.onFocus`) matches bridge window
    // even while host `document.hasFocus()` is false (separate renderer process).
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await act(async () => desktop!.emitVscodeFocus({ viewId: 'a|c1', machineId: 'a' }));
    expect(focusedCodeFrame()).toBe('a|c1');
    expect(windowFocused('a', 'win-1', ['/work'])).toBe('a|c1');
    expect(useCodeFrames.getState().windows['a|c1']).toBe('win-1');
    expect(sendingFrame('a', 'win-1', ['/work'])).toBe('a|c1');

    // Closing the VS Code pane destroys the native view immediately.
    await act(async () => {
      hub.model.mutate('a', (l) => L.closePane(l, 'code:c1'));
    });
    await flush();
    expect(desktop!.vscodeDestroys).toContain('a|c1');
  });
});
