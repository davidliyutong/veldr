// @vitest-environment jsdom
//
// A terminal pane's pinch zoom: zooms its own font size by 1 px per step,
// respects the font setting's bounds, persists across remounts while open,
// shows in the pane's header, and resets via resetPaneZoom or the header.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {}, send: () => {}, connected: true } }));

const { panes } = vi.hoisted(() => ({
  panes: [] as Array<{ terminal: string; created: { fontSize: number }; setAppearance: ReturnType<typeof vi.fn> }>,
}));

vi.mock('@workspace/terminal/vt/pane', () => ({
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

import { usePrefs } from '@host/preferences';
import { followPinch, PINCH_STEP_PX, resetPaneZoom, resetPaneZooms } from '@host/zoom';
import { fakeSettingsApi } from '@test/settings';
import { FakeHub, settle } from '@test/hub';
import { splitLayout } from '@test/layout';
import { TerminalView } from '../TerminalView';
import { PaneHeader } from '../../../../renderer/src/components/PaneHeader';

let t0 = 0;
function wheel(el: Element, deltaY: number, init: WheelEventInit = {}) {
  const ev = new WheelEvent('wheel', { deltaY, ctrlKey: true, bubbles: true, cancelable: true, ...init });
  Object.defineProperty(ev, 'timeStamp', { value: (t0 += 16) });
  act(() => void el.dispatchEvent(ev));
  return ev;
}
function pinch(el: Element, travel: number) {
  for (let left = Math.abs(travel); left > 0; left -= 4) wheel(el, Math.sign(travel) * Math.min(4, left));
}

const ui = withTestRoot();
let stop: () => void = () => {};

describe('TerminalView pinch zoom', () => {
  let hub: FakeHub;
  const term = (terminal: string) => panes.filter((p) => p.terminal === terminal).at(-1)!;
  const size = (terminal: string) => (term(terminal).setAppearance.mock.calls.at(-1)?.[0] as { fontSize: number } | undefined)?.fontSize;
  const render = () =>
    ui.renderAsync(
      createElement(
        'div',
        null,
        createElement(TerminalView, { m: 'a', terminal: 't1', focused: true, onActivate: () => {} }),
        createElement(TerminalView, { m: 'a', terminal: 't2', focused: false, onActivate: () => {} }),
      ),
    );

  beforeEach(async () => {
    t0 = 0;
    stop = followPinch();
    panes.length = 0;
    fakeSettingsApi();
    usePrefs.getState().setPref('termFontSize', 13);
    hub = new FakeHub();
    hub.machine(
      'a',
      [FakeHub.term('t1', { pid: 100 }), FakeHub.term('t2', { pid: 101 })],
      splitLayout({ terminal: 't1' }, { terminal: 't2' }, { id: 'w1', name: '', cwd: '/home/u' }),
    );
    hub.install().subscribe('a');
    await settle();
    await render();
  });
  afterEach(async () => {
    await ui.unmount();
    stop();
    resetPaneZooms();
  });

  it('zooms its own font by 1 px a step, the other terminal untouched', () => {
    const [h1, h2] = [...ui.host.querySelectorAll('.term-host')];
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
    const h1 = ui.host.querySelector('.term-host')!;
    pinch(h1, -PINCH_STEP_PX);
    expect(size('t1')).toBe(40);
    // Back down at once, not after the steps past the bound.
    pinch(h1, PINCH_STEP_PX);
    expect(size('t1')).toBe(39);
  });

  it('keeps its zoom while the pane is open, its view mounted again, and drops it once closed', async () => {
    pinch(ui.host.querySelector('.term-host')!, -PINCH_STEP_PX * 2);
    expect(size('t1')).toBe(15);
    await ui.renderAsync(null);
    await render();
    expect(term('t1').created.fontSize).toBe(15);
    act(() => void resetPaneZoom(ui.host));
    expect(size('t1')).toBe(13);
  });

  it('shows how much in its header, focused or not, and pressing that resets it', async () => {
    const pane = (terminal: string, focused: boolean) =>
      createElement(
        'div',
        { className: 'pane', 'data-pane': terminal, 'data-m': 'a' },
        createElement(PaneHeader, { m: 'a', pane: terminal, leaf: { terminal }, ws: 'w1', focused, zoomed: false }),
        createElement(TerminalView, { m: 'a', terminal, focused, onActivate: () => {} }),
      );
    await ui.renderAsync(createElement('div', null, pane('t1', false), pane('t2', true)));
    const level = () => ui.host.querySelector<HTMLButtonElement>('.pane-zoom-level');
    expect(level()).toBeNull();
    pinch(ui.host.querySelector('.term-host')!, -PINCH_STEP_PX * 2);
    expect(level()?.closest('.pane')?.getAttribute('data-pane')).toBe('t1');
    expect(level()?.textContent).toBe('115%');
    act(() => level()!.click());
    expect(size('t1')).toBe(13);
    expect(level()).toBeNull();
  });
});
