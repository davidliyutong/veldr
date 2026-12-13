// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The frames of browser panes: which are kept, hidden, and destroyed when
// closed, and that a native view survives its pane moving across tabs and
// tracks its slot geometry via NativeViewCoordinator.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import * as L from '../../../workbench/layout';
import { flushNativeViews, nativeViewsFor, resetNativeViews } from '../../../lib/nativeViews';
import { resetFindTargets } from '../../../findTarget';
import { useKeys, type Binding } from '../../../commands/keybindings';
import { KEEPALIVE_MS, collectBrowserShortcuts } from '../BrowserLayer';
import { frameKey, nextFrames, showPage, useFrames, type Frame, type ShownView } from '../frames';
import registry from '../../../../../spec/generated/registry.json';
import '../../../commands/commands';
import {
  createFakeDesktopHost,
  fakeBrowserApi,
  flush,
  json,
  mountPane,
  type FakeDesktopHost,
  type Harness,
} from '../../../__tests__/browserHarness';

const view = (m: string, id: string): ShownView => ({ m, id });
const shown = (...vs: ShownView[]) => Object.fromEntries(vs.map((v) => [frameKey(v.m, v.id), v]));
const alive = () => true;

describe('the frames of browser panes', () => {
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
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:3000/', isApp: false }]);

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
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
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

  it('deduplicates keepalive per (m, port) across multiple frames and pauses completely while hidden', async () => {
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

      // While hidden, zero keepalive requests fire across multiple windows.
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3)));
      expect(posts()).toBe(initialPosts + 1);

      // Showing the window again fires one immediate deduplicated keepalive check.
      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      await flush();
      expect(posts()).toBe(initialPosts + 2);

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
      expect(posts()).toBe(initialPosts + 3);
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });

  it('coalesces tab-switch hides and shows in a pre-paint microtask and places incoming views before hiding outgoing ones', async () => {
    const slotA = document.createElement('div');
    const slotB = document.createElement('div');
    document.body.append(slotA, slotB);
    const rectA = { left: 0, top: 40, width: 800, height: 600, right: 800, bottom: 640, x: 0, y: 40, toJSON: () => ({}) } as DOMRect;
    const rectB = { left: 0, top: 40, width: 800, height: 600, right: 800, bottom: 640, x: 0, y: 40, toJSON: () => ({}) } as DOMRect;
    slotA.getBoundingClientRect = () => rectA;
    slotB.getBoundingClientRect = () => rectB;

    const events: Array<{ view: string; rect: unknown }> = [];
    const coord = nativeViewsFor(document);
    try {
      const handleA = coord.register('browser:a', slotA, {
        ready: true,
        visible: true,
        place: (r) => events.push({ view: 'a', rect: r }),
      });
      // Placed on pre-paint microtask (before any rAF).
      await Promise.resolve();
      expect(events).toEqual([{ view: 'a', rect: { x: 0, y: 40, width: 800, height: 600 } }]);
      events.length = 0;

      // Simulate React commit switching from Web App A -> Web App B: A disposes first, B registers second.
      handleA.dispose();
      const handleB = coord.register('browser:b', slotB, {
        ready: true,
        visible: true,
        place: (r) => events.push({ view: 'b', rect: r }),
      });
      // Neither fired synchronously mid-commit.
      expect(events).toEqual([]);

      // On the pre-paint microtask, B is placed FIRST and A is hidden SECOND (zero blank gap).
      await Promise.resolve();
      expect(events).toEqual([
        { view: 'b', rect: { x: 0, y: 40, width: 800, height: 600 } },
        { view: 'a', rect: null },
      ]);
      handleB.dispose();
      await Promise.resolve();
    } finally {
      slotA.remove();
      slotB.remove();
    }
  });

  it('commits place(null) when a re-registered slot (after dispose or in-place replace) resolves to null', async () => {
    const slotA = document.createElement('div');
    const floatEl = document.createElement('div');
    document.body.append(slotA, floatEl);
    const rectA = { left: 0, top: 40, width: 800, height: 600, right: 800, bottom: 640, x: 0, y: 40, toJSON: () => ({}) } as DOMRect;
    const rectZero = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    let currentRect = rectA;
    slotA.getBoundingClientRect = () => currentRect;
    floatEl.getBoundingClientRect = () => rectA;

    const events: Array<{ tag: string; rect: unknown }> = [];
    const coord = nativeViewsFor(document);
    try {
      // 1. Place slot A visibly.
      const handle1 = coord.register('browser:a', slotA, {
        ready: true,
        visible: true,
        place: (r) => events.push({ tag: 'h1', rect: r }),
      });
      await Promise.resolve();
      expect(events).toEqual([{ tag: 'h1', rect: { x: 0, y: 40, width: 800, height: 600 } }]);
      events.length = 0;

      // 2. Dispose (queuing pendingHide), then re-register same key in same commit while occluded by [data-float].
      floatEl.setAttribute('data-float', '');
      handle1.dispose();
      const handle2 = coord.register('browser:a', slotA, {
        ready: true,
        visible: true,
        place: (r) => events.push({ tag: 'h2', rect: r }),
      });
      await Promise.resolve();
      expect(events).toEqual([{ tag: 'h2', rect: null }]);
      events.length = 0;

      // 3. Remove occlusion -> shows again; then replace in-place (without dispose) when slot collapses to 0x0.
      floatEl.removeAttribute('data-float');
      coord.flushNow();
      expect(events).toEqual([{ tag: 'h2', rect: { x: 0, y: 40, width: 800, height: 600 } }]);
      events.length = 0;

      currentRect = rectZero;
      const handle3 = coord.register('browser:a', slotA, {
        ready: true,
        visible: true,
        place: (r) => events.push({ tag: 'h3', rect: r }),
      });
      await Promise.resolve();
      expect(events).toEqual([{ tag: 'h3', rect: null }]);
      events.length = 0;

      // 4. Restore visible rect, then dispose + re-register at the same visible rect (fresh closure): no spurious hide.
      currentRect = rectA;
      coord.flushNow();
      expect(events).toEqual([{ tag: 'h3', rect: { x: 0, y: 40, width: 800, height: 600 } }]);
      events.length = 0;

      handle3.dispose();
      const handle4 = coord.register('browser:a', slotA, {
        ready: true,
        visible: true,
        place: (r) => events.push({ tag: 'h4', rect: r }),
      });
      await Promise.resolve();
      expect(events).toEqual([]);

      handle2.dispose();
      handle4.dispose();
      await Promise.resolve();
      expect(events).toEqual([{ tag: 'h4', rect: null }]);
    } finally {
      slotA.remove();
      floatEl.remove();
    }
  });
});
