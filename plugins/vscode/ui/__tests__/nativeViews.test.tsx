// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ViewRect } from '../../../../renderer/src/host';
import { nativeViewsFor, resetNativeViews, flushNativeViews } from '@host/nativeViews';
import { NativeCodeFrame } from '../native';
import { resetFrames, showSlot, type Frame, focusedFrame, useFrames, windowFocused } from '../frames';
import { createFakeDesktopHost, type FakeDesktopHost } from '@test/desktop';

import { CodeLayer, CodeSlot } from '../CodeLayer';
import { sendingFrame } from '../bridge';
import { vscodePlugin } from '..';
import { useTerms } from '../../../../renderer/src/state/terms';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import * as L from '@host/layout';
import { FakeHub, settle } from '@test/hub';
import { withPlugins } from '@test/plugins';
import { vscodeOn } from '@test/settings';

function IncomingNativeSlot({ el, onPlace }: { el: HTMLElement; onPlace: (rect: ViewRect | null) => void }) {
  useLayoutEffect(() => {
    const handle = nativeViewsFor(el.ownerDocument).register('browser:incoming', el, onPlace);
    return () => handle.dispose();
  }, [el, onPlace]);
  return null;
}

describe('isolated VS Code native views', () => {
  withPlugins([vscodePlugin]);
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('defers hide to NativeViewCoordinator pendingHides so an incoming view places before VS Code hides', async () => {
    const codeSlot = document.createElement('div');
    const incomingSlot = document.createElement('div');
    document.body.append(codeSlot, incomingSlot);
    const rect = new DOMRect(10, 40, 800, 600);
    codeSlot.getBoundingClientRect = () => rect;
    incomingSlot.getBoundingClientRect = () => rect;

    const frame: Frame = { m: 'a', id: 'c1', folder: '/w', load: 0 };
    const offSlot = showSlot({ m: 'a', id: 'c1', folder: '/w' }, codeSlot);
    try {
      await act(async () => {
        root.render(createElement(NativeCodeFrame, { k: 'a|c1', frame }));
      });
      await act(async () => void (await settle()));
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
    await act(async () => void (await settle()));
    expect(desktop.vscodePlaces).toEqual([{ viewId: 'a|c2', rect: null }]);
  });

  it('mounts via host().vscode without iframe DOM, hides on [data-float], matches bridge focus via onFocus, and destroys on close', async () => {
    vscodeOn();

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

    await act(async () => root.render(createElement(CodeHost)));
    await act(async () => void (await settle()));

    // Isolated VS Code mounts via host().vscode with ZERO <iframe> elements.
    expect(hostEl.querySelector('iframe')).toBeNull();
    expect(desktop.vscodeOpens).toEqual([{ viewId: 'a|c1', machineId: 'a', folder: '/work' }]);

    const slot = hostEl.querySelector<HTMLElement>('.code-slot')!;
    slot.getBoundingClientRect = () => new DOMRect(200, 60, 800, 600);
    await act(async () => flushNativeViews(document));
    expect(desktop.vscodePlaces.at(-1)).toEqual({
      viewId: 'a|c1',
      rect: { x: 200, y: 60, width: 800, height: 600 },
    });

    // Intersecting [data-float] hides the isolated VS Code view.
    const palette = document.createElement('div');
    palette.setAttribute('data-float', '');
    document.body.append(palette);
    palette.getBoundingClientRect = () => new DOMRect(300, 100, 400, 300);
    await act(async () => flushNativeViews(document));
    expect(desktop.vscodePlaces.at(-1)).toEqual({ viewId: 'a|c1', rect: null });
    palette.remove();
    await act(async () => flushNativeViews(document));
    expect(desktop.vscodePlaces.at(-1)?.rect).toEqual({ x: 200, y: 60, width: 800, height: 600 });

    // Focus reported by main process (`vscode.onFocus`) matches bridge window
    // even while host `document.hasFocus()` is false (separate renderer process).
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await act(async () => desktop.emitVscodeFocus({ viewId: 'a|c1', machineId: 'a' }));
    expect(focusedFrame()).toBe('a|c1');
    expect(windowFocused('a', 'win-1', ['/work'])).toBe('a|c1');
    expect(useFrames.getState().windows['a|c1']).toBe('win-1');
    expect(sendingFrame('a', 'win-1', ['/work'])).toBe('a|c1');

    // Closing the VS Code pane destroys the native view immediately.
    await act(async () => {
      hub.model.mutate('a', (l) => L.closePane(l, 'code:c1'));
    });
    await act(async () => void (await settle()));
    expect(desktop.vscodeDestroys).toContain('a|c1');
  });
});
