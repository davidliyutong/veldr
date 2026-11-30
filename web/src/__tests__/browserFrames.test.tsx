// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://app.localhost/"}
//
// The frames of browser panes: which are kept, hidden, and destroyed when
// closed, and that a native view survives its pane moving across tabs and
// tracks its slot geometry via NativeViewCoordinator.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import * as L from '../term/layout';
import { flushNativeViews, resetNativeViews } from '../lib/nativeViews';
import { frameKey, nextFrames, useFrames, type Frame, type ShownView } from '../plugins/browser/frames';
import { createFakeDesktopHost, fakeBrowserApi, flush, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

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
});
