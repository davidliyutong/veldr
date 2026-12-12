// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// NativeCodeFrame coordinator hide ordering (plugins/vscode/native.ts):
// disposing a previously registered coordinator handle coalesces its hide via
// NativeViewCoordinator's pendingHides so incoming native views place first.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ViewRect } from '../host';
import { nativeViewsFor, resetNativeViews } from '../lib/nativeViews';
import { NativeCodeFrame } from '../plugins/vscode/native';
import { resetFrames, showSlot, type Frame } from '../plugins/vscode/frames';
import { createFakeDesktopHost, type FakeDesktopHost } from './browserHarness';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function IncomingNativeSlot({ el, onPlace }: { el: HTMLElement; onPlace: (rect: ViewRect | null) => void }) {
  useLayoutEffect(() => {
    const handle = nativeViewsFor(el.ownerDocument).register('browser:incoming', el, {
      ready: true,
      visible: true,
      place: onPlace,
    });
    return () => handle.dispose();
  }, [el, onPlace]);
  return null;
}

describe('NativeCodeFrame coordinator hide ordering', () => {
  let desktop: FakeDesktopHost;
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetFrames();
    resetNativeViews();
    desktop = createFakeDesktopHost();
    desktop.install();
    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    hostEl.remove();
    resetFrames();
    resetNativeViews();
    desktop.uninstall();
    vi.restoreAllMocks();
  });

  it('defers hide to NativeViewCoordinator pendingHides so an incoming view places before VS Code hides', async () => {
    const codeSlot = document.createElement('div');
    const incomingSlot = document.createElement('div');
    document.body.append(codeSlot, incomingSlot);
    const rect = { left: 10, top: 40, width: 800, height: 600, right: 810, bottom: 640, x: 10, y: 40, toJSON: () => ({}) } as DOMRect;
    codeSlot.getBoundingClientRect = () => rect;
    incomingSlot.getBoundingClientRect = () => rect;

    const frame: Frame = { m: 'a', id: 'c1', folder: '/w', load: 0 };
    const offSlot = showSlot({ m: 'a', id: 'c1', folder: '/w' }, codeSlot);
    try {
      await act(async () => {
        root.render(createElement(NativeCodeFrame, { k: 'a|c1', frame }));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(desktop.vscodePlaces).toEqual([{ viewId: 'a|c1', rect: { x: 10, y: 40, width: 800, height: 600 } }]);
      desktop.vscodePlaces.length = 0;

      // Record unified ordering across incoming view placement and VS Code hide.
      const order: Array<{ kind: string; rect: unknown }> = [];
      const origPlace = desktop.ports.vscode.place;
      desktop.ports.vscode.place = (viewId, r) => {
        order.push({ kind: `vscode:${viewId}`, rect: r });
        origPlace(viewId, r);
      };
      const onIncomingPlace = (r: ViewRect | null) => order.push({ kind: 'browser:incoming', rect: r });

      // In one React commit where NativeCodeFrame precedes the incoming view:
      // NativeCodeFrame's useLayoutEffect runs first (disposing its handle and seeing !el),
      // then IncomingNativeSlot's useLayoutEffect registers. No synchronous vscode.place(null)
      // may fire ahead of the incoming view's pre-paint microtask placement.
      await act(async () => {
        offSlot();
        root.render(
          createElement(
            Fragment,
            null,
            createElement(NativeCodeFrame, { k: 'a|c1', frame }),
            createElement(IncomingNativeSlot, { el: incomingSlot, onPlace: onIncomingPlace }),
          ),
        );
      });
      expect(order).toEqual([
        { kind: 'browser:incoming', rect: { x: 10, y: 40, width: 800, height: 600 } },
        { kind: 'vscode:a|c1', rect: null },
      ]);
    } finally {
      offSlot();
      codeSlot.remove();
      incomingSlot.remove();
    }
  });

  it('hides explicitly when becoming ready without ever holding a coordinator handle', async () => {
    const frame: Frame = { m: 'a', id: 'c2', folder: '/w', load: 0 };
    // Never shown (no slot registered): once open resolves and ready becomes true,
    // hadHandleRef is false so NativeCodeFrame calls vscode.place(k, null).
    await act(async () => {
      root.render(createElement(NativeCodeFrame, { k: 'a|c2', frame }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(desktop.vscodePlaces).toEqual([{ viewId: 'a|c2', rect: null }]);
  });
});
