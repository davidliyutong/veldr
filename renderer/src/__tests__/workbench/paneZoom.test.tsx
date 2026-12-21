// @vitest-environment jsdom
//
// A pane's own zoom (zoom.ts): a pinch (Chromium's wheel events with
// ctrlKey, as Ctrl held with the wheel) over a registered pane or Monaco
// editor zooms that pane alone; a pinch anywhere else does nothing and is
// cancelled so the window never zooms. Terminal pinch is in
// plugins/terminals/ui/__tests__/terminalZoom.test.tsx, preview pinch in
// plugins/quicklook/ui/__tests__/previewZoom.test.tsx, and PDF pinch in
// plugins/pdf/ui/__tests__/pdfView.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import { zoomEditorFont, type FontFollower } from '../../editor/monaco';
import { usePrefs } from '../../core/prefs';
import { followPinch, onPinchWheel, PINCH_STEP_PX, registerPaneZoom, resetPaneZoom, resetPaneZooms, type PaneZoom } from '../../core/zoom';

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
