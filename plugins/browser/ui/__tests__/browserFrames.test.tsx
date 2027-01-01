// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The frames of browser panes: which are kept, hidden, and destroyed when
// closed, and that a native view survives its pane moving across tabs and
// tracks its slot geometry via NativeViewCoordinator.

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import * as L from '@host/layout';
import { useDetachedTabs } from '@host/detachedWindow';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { layoutOf, viewTab, workspaceOf } from '@test/layout';
import { withTestRoot } from '@test/teardown';
import { flushNativeViews, resetNativeViews } from '@host/nativeViews';
import { resetFindTargets } from '@host/findTarget';
import { useKeys, type Binding } from '../../../../renderer/src/commands/keybindings';
import { BrowserLayer, KEEPALIVE_MS, collectBrowserShortcuts } from '../BrowserLayer';
import { frameKey, nextFrames, showPage, useFrames, type Frame, type ShownView } from '../frames';
import registry from '../../../../spec/generated/registry.json';
import '../../../../renderer/src/commands/commands';
import { createFakeDesktopHost, fakeBrowserApi, flush, json, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

const view = (m: string, id: string): ShownView => ({ m, id });
const shown = (...vs: ShownView[]) => Object.fromEntries(vs.map((v) => [frameKey(v.m, v.id), v]));
const alive = () => true;

describe('the frames of browser panes', () => {
  const ui = withTestRoot();

  it('keeps one frame per pane on screen and preserves alive hidden frames in order', () => {
    let f = nextFrames({}, shown(view('a', 'x')), alive, 1000);
    expect(f).toEqual({ 'a|x': { m: 'a', id: 'x', load: 0 } });
    f = nextFrames(f, shown(view('a', 'y')), alive, 2000);
    expect(f).toEqual({
      'a|x': { m: 'a', id: 'x', load: 0, hidden: 2000 },
      'a|y': { m: 'a', id: 'y', load: 0 },
    });
    f = nextFrames(f, shown(view('a', 'x'), view('a', 'y')), alive, 3000);
    expect(f['a|x'].hidden).toBeUndefined();
    expect(Object.keys(f)).toEqual(['a|x', 'a|y']);
    // Nothing changed: the same object.
    expect(nextFrames(f, shown(view('a', 'x'), view('a', 'y')), alive, 4000)).toBe(f);
  });

  it('drops hidden frames immediately once their view leaves its layout, keeping unknown layouts', () => {
    let f: Record<string, Frame> = {};
    for (let i = 0; i < 6; i++) f = nextFrames(f, shown(view('a', `${i}`)), alive, i * 1000);
    expect(Object.keys(f)).toEqual(['a|0', 'a|1', 'a|2', 'a|3', 'a|4', 'a|5']);
    // Closed in the layout: dropped at once; unknown layout: kept.
    f = nextFrames(f, shown(view('b', 'z')), (fr) => (fr.id === '3' ? false : undefined), 20_000);
    expect(Object.keys(f)).toEqual(['a|0', 'a|1', 'a|2', 'a|4', 'a|5', 'b|z']);
    // A frame on screen stays whatever its view says.
    expect(Object.keys(nextFrames(f, shown(view('a', '4')), () => false, 21_000))).toEqual(['a|4']);
  });

  it('retains the shared frame when its pane moves to a detached window', async () => {
    const hub = new FakeHub();
    hub.machine(
      'local',
      [],
      layoutOf(workspaceOf([viewTab({ id: 'b1', plugin: 'browser', kind: 'page' })], { id: 'ws1', name: 'demo', cwd: '/tmp' })),
    );
    await hub.mount(readyMachine('local', { kind: 'local' }));
    await settle();
    useDetachedTabs.setState({ records: {} });
    useFrames.setState({
      frames: { 'local|b1': { m: 'local', id: 'b1', hidden: Date.now(), load: 0 } },
      shown: {},
      pages: {},
      nav: {},
      retries: {},
    });
    try {
      await ui.renderAsync(createElement(BrowserLayer));
      expect(useFrames.getState().frames['local|b1']).toBeDefined();
      await act(async () => {
        useDetachedTabs.setState({ records: { wb: { winId: 'wb', m: 'local', panes: ['view:b1'] } } });
      });
      expect(useFrames.getState().frames['local|b1']).toBeDefined();
    } finally {
      await ui.unmount();
      useDetachedTabs.setState({ records: {} });
      useFrames.setState({ frames: {}, shown: {}, pages: {}, nav: {}, retries: {} });
    }
  });
});

describe('a native browser view lifecycle', () => {
  let h: Harness | undefined;
  let desktop: FakeDesktopHost | undefined;

  beforeEach(() => {
    desktop = createFakeDesktopHost();
    desktop.install();
  });

  afterEach(() => {
    h?.unmount();
    h = undefined;
    desktop?.uninstall();
    desktop = undefined;
    resetNativeViews();
    resetFindTargets();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is not recreated when its pane moves or hides, and is destroyed when closed', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(document.querySelector('.browser-layer iframe')).toBeNull();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:3000/', adopt: true, isApp: false }]);

    // The pane moves: out of its tab into a tab of its own, selected.
    await act(async () => h!.hub.model.mutate('a', (l) => L.moveToNewTab(l, 'view:p1', 'w1')));
    await flush();
    expect(desktop!.browserCreates).toHaveLength(1);
    expect(desktop!.browserDestroys).toEqual([]);

    // Another tab is shown: the pane is off screen, its native view stays alive (hidden).
    await act(async () => h!.hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0)));
    await flush();
    expect(desktop!.browserCreates).toHaveLength(1);
    expect(desktop!.browserDestroys).toEqual([]);
    expect(Object.values(useFrames.getState().frames).map((f) => f.hidden !== undefined)).toEqual([true]);

    // Shown again.
    await act(async () => h!.hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 1)));
    await flush();
    expect(desktop!.browserCreates).toHaveLength(1);
    expect(Object.values(useFrames.getState().frames).map((f) => f.hidden)).toEqual([undefined]);

    // Closed: the view leaves its layout and its native view is destroyed.
    await act(async () => h!.hub.model.mutate('a', (l) => L.closePane(l, 'view:p1')));
    await flush();
    expect(desktop!.browserDestroys).toContain('a|p1');
    expect(useFrames.getState().frames).toEqual({});
    expect(useFrames.getState().pages).toEqual({});
  });

  it('a URL change during adoption supersedes the pending location and a late failure', async () => {
    fakeBrowserApi();
    let fail!: () => void;
    const initial = new Promise<{ ok: false; error: 'unavailable' }>((resolve) => {
      fail = () => resolve({ ok: false, error: 'unavailable' });
    });
    const open = vi.spyOn(desktop!.ports.browser, 'create').mockReturnValueOnce(initial);
    h = await mountPane({ url: 'https://one.example/' });
    await flush();
    expect(open).toHaveBeenCalledTimes(1);
    const url = 'https://two.example/';
    await act(async () => showPage('a|p1', { src: url, url }));
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ url, adopt: false }));
    fail();
    await flush();
    expect(useFrames.getState().viewErrors['a|p1']).toBeUndefined();
  });

  it('places the native view over the slot of its pane and hides when off screen', async () => {
    fakeBrowserApi();
    const proto = HTMLElement.prototype as unknown as { getBoundingClientRect(): DOMRect };
    const original = proto.getBoundingClientRect;
    proto.getBoundingClientRect = function () {
      return (this as HTMLElement).classList.contains('browser-slot')
        ? ({ left: 10, top: 20, width: 300, height: 200, right: 310, bottom: 220, x: 10, y: 20, toJSON: () => ({}) } as DOMRect)
        : original.call(this);
    };
    try {
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      await act(async () => flushNativeViews(document));
      expect(desktop!.browserPlaces.at(-1)).toEqual({
        viewId: 'a|p1',
        rect: { x: 10, y: 20, width: 300, height: 200 },
      });
      // Off screen it is hidden (`place(viewId, null)`).
      await act(async () => h!.hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0)));
      await flush();
      await act(async () => flushNativeViews(document));
      expect(desktop!.browserPlaces.at(-1)).toEqual({ viewId: 'a|p1', rect: null });
    } finally {
      proto.getBoundingClientRect = original;
    }
  });

  it('opens inline PaneFindBar on forwarded Cmd+F, drives native findInPage/foundInPage, and restores focus on Escape', async () => {
    fakeBrowserApi();
    useKeys.setState({ effective: registry.keybindings.mac as Binding[] });
    const shortcuts = collectBrowserShortcuts(registry.keybindings.mac as Binding[]);
    expect(shortcuts).toContain('cmd+f');
    expect(shortcuts).toContain('cmd+g');
    expect(shortcuts).toContain('cmd+shift+g');

    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();

    // Forward Cmd+F from the native WebContentsView.
    await act(async () =>
      desktop!.emitShortcut({
        viewId: 'a|p1',
        stroke: 'cmd+f',
        key: 'f',
        code: 'KeyF',
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
      }),
    );
    const bar = document.querySelector<HTMLElement>('.browser-find-strip .find-bar');
    expect(bar).not.toBeNull();
    // Inline find bar does not carry [data-float] so it never occludes the WebContentsView.
    expect(bar!.hasAttribute('data-float')).toBe(false);

    const input = bar!.querySelector<HTMLInputElement>('.find-input')!;
    expect(document.activeElement).toBe(input);

    // Type query -> triggers host().browser.findInPage.
    await fillInput(input, 'hello');
    expect(desktop!.browserFindInPages.at(-1)).toEqual({
      viewId: 'a|p1',
      text: 'hello',
      forward: true,
      findNext: false,
      matchCase: false,
    });

    // Main process emits found-in-page -> match counter updates.
    await act(async () => desktop!.emitFoundInPage({ viewId: 'a|p1', activeMatchOrdinal: 2, matches: 5, finalUpdate: true }));
    expect(bar!.querySelector('.find-count')?.textContent).toBe('2 of 5');

    // Step next (Cmd+G forwarded) and previous (Shift+Cmd+G forwarded).
    await act(async () =>
      desktop!.emitShortcut({
        viewId: 'a|p1',
        stroke: 'cmd+g',
        key: 'g',
        code: 'KeyG',
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
      }),
    );
    expect(desktop!.browserFindInPages.at(-1)).toEqual({
      viewId: 'a|p1',
      text: 'hello',
      forward: true,
      findNext: true,
      matchCase: false,
    });

    await act(async () =>
      desktop!.emitShortcut({
        viewId: 'a|p1',
        stroke: 'cmd+shift+g',
        key: 'G',
        code: 'KeyG',
        meta: true,
        ctrl: false,
        alt: false,
        shift: true,
      }),
    );
    expect(desktop!.browserFindInPages.at(-1)).toEqual({
      viewId: 'a|p1',
      text: 'hello',
      forward: false,
      findNext: true,
      matchCase: false,
    });

    // Toggle Match Case -> re-runs search with matchCase: true.
    const caseBtn = bar!.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    await act(async () => caseBtn.click());
    expect(desktop!.browserFindInPages.at(-1)).toEqual({
      viewId: 'a|p1',
      text: 'hello',
      forward: true,
      findNext: false,
      matchCase: true,
    });

    // Escape closes the bar, stops findInPage, and refocuses the native view.
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.querySelector('.browser-find-strip')).toBeNull();
    expect(desktop!.browserStopFindInPages.at(-1)).toEqual({ viewId: 'a|p1', action: 'clearSelection' });
    expect(desktop!.browserFocuses.at(-1)).toBe('a|p1');
  });

  it('deduplicates keepalive per (m, port) across multiple frames, keeps refreshing while hidden, and stops on window close', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    try {
      let localPort = 3000;
      const calls = fakeBrowserApi({
        forward: () => json({ m: 'a', port: 3000, local: localPort, created: '', connections: 0 }),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();

      // Add a second browser tab/frame p2 on the exact same (m: 'a', port: 3000).
      await act(async () => {
        h!.hub.model.mutate('a', (l) => ({
          ...l,
          workspaces: l.workspaces.map((ws) => ({
            ...ws,
            tabs: [
              ...ws.tabs,
              {
                id: 'p2',
                root: { view: { id: 'p2', plugin: 'browser', kind: 'page', url: 'http://localhost:3000/two', m: 'a', port: 3000 } },
                focused: 'view:p2',
              },
            ],
          })),
        }));
        useFrames.setState((s) => ({ shown: { ...s.shown, 'a|p2': { m: 'a', id: 'p2' } } }));
        showPage('a|p2', {
          url: 'http://localhost:3000/two',
          src: 'http://localhost:3000/two',
          forward: { m: 'a', port: 3000, local: 3000 },
        });
      });
      await flush();
      expect(Object.keys(useFrames.getState().frames).sort()).toEqual(['a|p1', 'a|p2']);

      const posts = () => calls.filter((c) => c.method === 'POST').length;
      const initialPosts = posts();

      // One KEEPALIVE_MS window fires ONE deduplicated POST (not two), and updates both frames if local port changed.
      localPort = 41000;
      await act(async () => void (await vi.advanceTimersByTimeAsync(KEEPALIVE_MS + 50)));
      await flush();
      expect(posts()).toBe(initialPosts + 1);
      expect(useFrames.getState().pages['a|p1']?.src).toBe('http://localhost:41000/');
      expect(useFrames.getState().pages['a|p2']?.src).toBe('http://localhost:41000/two');

      // While hidden (live window), keepalive continues refreshing once per KEEPALIVE_MS window.
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3)));
      await flush();
      expect(posts()).toBe(initialPosts + 4);

      // Showing the window again fires one immediate deduplicated wake sync.
      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      await flush();
      expect(posts()).toBe(initialPosts + 5);

      // Closing p2 still keeps keepalive running for p1.
      await act(async () => {
        useFrames.setState((s) => {
          const nextShown = { ...s.shown };
          delete nextShown['a|p2'];
          return { shown: nextShown };
        });
        h!.hub.model.mutate('a', (l) => L.closePane(l, 'view:p2'));
      });
      await flush();
      await act(async () => void (await vi.advanceTimersByTimeAsync(KEEPALIVE_MS + 50)));
      await flush();
      expect(posts()).toBe(initialPosts + 6);

      // Destroying the window stops keepalive so idle auto forwards can be reaped.
      h!.unmount();
      h = undefined;
      await act(async () => void (await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 2)));
      await flush();
      expect(posts()).toBe(initialPosts + 6);
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });
});
