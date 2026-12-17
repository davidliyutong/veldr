// @vitest-environment jsdom
//
// PreviewPane pinch zoom: scales its content body through zoom levels while
// ignoring its toolbar, and resets via resetPaneZoom.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { readyMachine, seedMachines, settle } from '@test/hub';
import { followPinch, PINCH_STEP_PX, resetPaneZoom, resetPaneZooms } from '@host/zoom';
import { PreviewPane } from '../PreviewPane';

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

beforeEach(() => {
  t0 = 0;
  stop = followPinch();
  seedMachines([readyMachine('m', { updated_at: 1 })]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('some text', { status: 200 })),
  );
});

afterEach(async () => {
  await ui.unmount();
  stop();
  resetPaneZooms();
  vi.unstubAllGlobals();
});

describe('PreviewPane pinch zoom', () => {
  it('scales its content through the zoom levels', async () => {
    await ui.renderAsync(createElement(PreviewPane, { m: 'm', pane: 'preview:p1', path: '/srv/notes.txt' }));
    for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
    const body = ui.host.querySelector<HTMLElement>('.preview-body')!;
    expect(body.style.zoom).toBe('');
    pinch(body.querySelector('.text-preview') ?? body, -PINCH_STEP_PX);
    expect(body.style.zoom).toBe('1.1');
    pinch(body, -PINCH_STEP_PX);
    expect(body.style.zoom).toBe('1.25');
    pinch(body, PINCH_STEP_PX * 3);
    expect(body.style.zoom).toBe('0.9');
    // Its toolbar is not its content.
    pinch(ui.host.querySelector('[data-pane-bar]')!, -PINCH_STEP_PX);
    expect(body.style.zoom).toBe('0.9');
    act(() => void resetPaneZoom(ui.host));
    expect(body.style.zoom).toBe('');
  });
});
