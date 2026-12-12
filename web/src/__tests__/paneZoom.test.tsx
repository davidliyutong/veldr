// @vitest-environment jsdom
//
// A pane's own zoom (zoom.ts): a pinch (Chromium's wheel events with
// ctrlKey, as Ctrl held with the wheel) over a terminal, an editor or a
// preview zooms that pane alone, in its own steps; a pinch anywhere else
// does nothing and is cancelled, so the window never zooms; the zoom lasts
// while the pane is open. Reset Zoom is in zoom.test.ts, the PDF's pinch in
// plugins/pdf/__tests__/pdfView.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {}, send: () => {}, connected: true } }));

const { panes } = vi.hoisted(() => ({
  panes: [] as Array<{ terminal: string; created: { fontSize: number }; setAppearance: ReturnType<typeof vi.fn> }>,
}));

vi.mock('../vt/pane', () => ({
  TermPane: class {
    attached = false;
    terminal: string;
    created: { fontSize: number };
    setAppearance = vi.fn();
    setScrollback = vi.fn();
    setOptionIsMeta = vi.fn();
    off: () => void;
    constructor(
      _h: HTMLElement,
      _c: HTMLCanvasElement | null,
      _t: HTMLTextAreaElement,
      o: Record<string, unknown>,
      appearance: { fontSize: number },
    ) {
      this.terminal = o.address as string;
      this.created = appearance;
      panes.push(this);
      this.off = (o.onProgram as (fn: (pid: number | undefined) => void) => () => void)(() => {});
    }
    focus() {}
    setShown() {}
    dispose() {
      this.off();
    }
  },
}));

import { PreviewPane } from '../components/PreviewPane';
import { TerminalView } from '../components/TerminalView';
import { zoomEditorFont, type FontFollower } from '../plugins/monaco';
import { usePrefs } from '../prefs';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { followPinch, onPinchWheel, PINCH_STEP_PX, registerPaneZoom, resetPaneZoom, resetPaneZooms, type PaneZoom } from '../zoom';
import { fakeSettingsApi } from './fakeSettings';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let t0 = 0;
/** A wheel event over el: a pinch by default (ctrlKey), deltaY in pixels. */
function wheel(el: Element, deltaY: number, init: WheelEventInit = {}) {
  const ev = new WheelEvent('wheel', { deltaY, ctrlKey: true, bubbles: true, cancelable: true, ...init });
  // One stream of events: a frame apart.
  Object.defineProperty(ev, 'timeStamp', { value: (t0 += 16) });
  act(() => void el.dispatchEvent(ev));
  return ev;
}
/** A pinch of travel px (negative: fingers apart, bigger) in events of 4 px. */
function pinch(el: Element, travel: number) {
  for (let left = Math.abs(travel); left > 0; left -= 4) wheel(el, Math.sign(travel) * Math.min(4, left));
}

function fakeZoom(): PaneZoom & { steps: number[] } {
  const steps: number[] = [];
  return { steps, step: (d) => void steps.push(d), zoomed: () => steps.length > 0, reset: () => void (steps.length = 0) };
}

let stop: () => void = () => {};
beforeEach(() => {
  t0 = 0;
  stop = followPinch();
});
afterEach(() => {
  stop();
  resetPaneZooms();
  document.body.innerHTML = '';
});

describe('a pinch', () => {
  it('steps the pane under it by its travel, a step per PINCH_STEP_PX, either way', () => {
    const pane = document.createElement('div');
    const inner = document.createElement('span');
    pane.append(inner);
    document.body.append(pane);
    const zoom = fakeZoom();
    const off = registerPaneZoom(pane, zoom);
    pinch(inner, -(PINCH_STEP_PX - 2));
    expect(zoom.steps).toEqual([]);
    pinch(inner, -2);
    expect(zoom.steps).toEqual([1]);
    pinch(inner, -PINCH_STEP_PX * 2);
    expect(zoom.steps).toEqual([1, 1, 1]);
    // A pause ends a pinch: what it left counts no more.
    pinch(inner, -(PINCH_STEP_PX - 2));
    t0 += 1000;
    pinch(inner, -2);
    expect(zoom.steps).toEqual([1, 1, 1]);
    pinch(inner, PINCH_STEP_PX + 2);
    expect(zoom.steps).toEqual([1, 1, 1, -1]);
    // A mouse's notch with Ctrl, and a notch in lines, are a step each.
    wheel(inner, -120);
    wheel(inner, 3, { deltaMode: 1 });
    expect(zoom.steps).toEqual([1, 1, 1, -1, 1, -1]);
    off();
    expect(pane.hasAttribute('data-pane-zoom')).toBe(false);
  });

  it('goes no further than the pane, and zooms only the innermost pane under it', () => {
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    outer.append(inner);
    document.body.append(outer);
    const a = fakeZoom();
    const b = fakeZoom();
    registerPaneZoom(outer, a);
    registerPaneZoom(inner, b);
    const below = vi.fn();
    inner.addEventListener('wheel', below);
    const ev = wheel(inner, -100);
    expect(b.steps).toEqual([1]);
    expect(a.steps).toEqual([]);
    expect(ev.defaultPrevented).toBe(true);
    expect(below).not.toHaveBeenCalled();
  });

  it('does nothing elsewhere but is cancelled, so the window never zooms', () => {
    const list = document.createElement('div');
    document.body.append(list);
    const below = vi.fn();
    list.addEventListener('wheel', below);
    const ev = wheel(list, -100);
    expect(ev.defaultPrevented).toBe(true);
    // What is there still gets it (a canvas with a zoom of its own).
    expect(below).toHaveBeenCalledTimes(1);
  });

  it('leaves the wheel without Ctrl, and the swipes’ keys, alone', () => {
    const pane = document.createElement('div');
    document.body.append(pane);
    const zoom = fakeZoom();
    registerPaneZoom(pane, zoom);
    for (const init of [{ ctrlKey: false }, { metaKey: true }, { altKey: true }]) {
      const ev = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true, ctrlKey: true, ...init });
      expect(onPinchWheel(ev)).toBe(false);
      pane.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(zoom.steps).toEqual([]);
  });
});

describe('a terminal', () => {
  let host: HTMLDivElement;
  let root: Root;
  let hub: FakeHub;
  const term = (terminal: string) => panes.filter((p) => p.terminal === terminal).at(-1)!;
  const size = (terminal: string) => (term(terminal).setAppearance.mock.calls.at(-1)?.[0] as { fontSize: number } | undefined)?.fontSize;
  const render = () =>
    act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(TerminalView, { m: 'a', terminal: 't1', focused: true, onActivate: () => {} }),
          createElement(TerminalView, { m: 'a', terminal: 't2', focused: false, onActivate: () => {} }),
        ),
      ),
    );

  beforeEach(async () => {
    panes.length = 0;
    fakeSettingsApi();
    usePrefs.getState().setPref('termFontSize', 13);
    hub = new FakeHub();
    hub.machine('a', [FakeHub.term('t1', { pid: 100 }), FakeHub.term('t2', { pid: 101 })], {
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
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await render();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('zooms its own font by 1 px a step, the other terminal untouched', () => {
    const [h1, h2] = [...host.querySelectorAll('.term-host')];
    pinch(h1, -PINCH_STEP_PX);
    expect(size('t1')).toBe(14);
    pinch(h1, PINCH_STEP_PX * 3);
    expect(size('t1')).toBe(11);
    expect(size('t2')).toBe(13);
    pinch(h2, -PINCH_STEP_PX);
    expect(size('t2')).toBe(14);
    expect(size('t1')).toBe(11);
  });

  it('stays within the font setting’s bounds', async () => {
    await act(async () => usePrefs.getState().setPref('termFontSize', 40));
    const h1 = host.querySelector('.term-host')!;
    pinch(h1, -PINCH_STEP_PX);
    expect(size('t1')).toBe(40);
    // Back down at once, not after the steps past the bound.
    pinch(h1, PINCH_STEP_PX);
    expect(size('t1')).toBe(39);
  });

  it('keeps its zoom while the pane is open, its view mounted again, and drops it once closed', async () => {
    pinch(host.querySelector('.term-host')!, -PINCH_STEP_PX * 2);
    expect(size('t1')).toBe(15);
    await act(async () => root.render(null));
    await render();
    expect(term('t1').created.fontSize).toBe(15);
    // Reset Zoom of the pane (commands.ts, zoom.test.ts) puts it back.
    act(() => void resetPaneZoom(host));
    expect(size('t1')).toBe(13);
  });
});

describe('an editor', () => {
  it('zooms its own font, the settings’ size kept by the others', () => {
    const follower = () => {
      const disposers: Array<() => void> = [];
      const e = { updateOptions: vi.fn(), onDidDispose: (fn: () => void) => void disposers.push(fn) };
      return { e: e as FontFollower & typeof e, dispose: () => disposers.forEach((fn) => fn()) };
    };
    usePrefs.getState().setPref('termFontSize', 13);
    const [el1, el2] = [document.createElement('div'), document.createElement('div')];
    document.body.append(el1, el2);
    const [a, b] = [follower(), follower()];
    zoomEditorFont(el1, a.e);
    zoomEditorFont(el2, b.e);
    pinch(el1, -PINCH_STEP_PX * 2);
    expect(a.e.updateOptions.mock.calls.at(-1)?.[0]).toMatchObject({ fontSize: 15 });
    expect(b.e.updateOptions).not.toHaveBeenCalled();
    expect(resetPaneZoom(document.body)).toBe(true);
    expect(a.e.updateOptions.mock.calls.at(-1)?.[0]).toMatchObject({ fontSize: 13 });
    expect(resetPaneZoom(document.body)).toBe(false);
    // Disposed: a pinch over its place zooms nothing.
    const calls = a.e.updateOptions.mock.calls.length;
    a.dispose();
    pinch(el1, -PINCH_STEP_PX);
    expect(a.e.updateOptions).toHaveBeenCalledTimes(calls);
  });
});

describe('a preview', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    useStore.setState({
      machines: { m: { id: 'm', label: 'm', kind: 'ssh', status: 'ready', enabled: true, updated_at: 1 } as MachineState },
      order: ['m'],
      viewOnly: false,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('some text', { status: 200 })),
    );
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('scales its content through the zoom levels', async () => {
    await act(async () => root.render(createElement(PreviewPane, { m: 'm', pane: 'preview:p1', path: '/srv/notes.txt' })));
    for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
    const body = host.querySelector<HTMLElement>('.preview-body')!;
    expect(body.style.zoom).toBe('');
    pinch(body.querySelector('.text-preview') ?? body, -PINCH_STEP_PX);
    expect(body.style.zoom).toBe('1.1');
    pinch(body, -PINCH_STEP_PX);
    expect(body.style.zoom).toBe('1.25');
    pinch(body, PINCH_STEP_PX * 3);
    expect(body.style.zoom).toBe('0.9');
    // Its toolbar is not its content.
    pinch(host.querySelector('[data-pane-bar]')!, -PINCH_STEP_PX);
    expect(body.style.zoom).toBe('0.9');
    act(() => void resetPaneZoom(host));
    expect(body.style.zoom).toBe('');
  });
});
