// @vitest-environment jsdom
//
// A pointer drag (drag.ts: panes, tabs, panels) says under its ghost what
// releasing on the target under the pointer does, with the kit's line
// (ui/DropTarget.tsx showDropHint), as every drop target says it; the line
// goes with the target and with the drag.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {} } }));

import '../../i18n';
import { trackDrag, edgeScroll, elementAtPoint } from '../../workbench/drag';
import { near, insertSlot } from '../../workbench/reorderDrag';
import { paneDropText, dropZone } from '../../workbench/paneDrag';

const hint = () => document.querySelector<HTMLElement>('.ui-drop-hint');

function pointer(type: string, x: number, y: number, screenY = y) {
  window.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y, screenX: x, screenY }));
}

afterEach(() => {
  window.dispatchEvent(new Event('pointercancel'));
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('a pointer drag', () => {
  it('says under its ghost what releasing on the target does, and only there', async () => {
    vi.useFakeTimers();
    const drop = vi.fn(async () => {});
    trackDrag<string>(
      { clientX: 10, clientY: 10, screenX: 10, screenY: 10, pointerId: 1 },
      {
        label: 'zsh',
        find: (x) => (x > 100 ? 'pane' : x > 50 ? 'slot' : undefined),
        marker: () => ({ box: { left: 0, top: 0, width: 10, height: 10 }, zone: 'center' }),
        describe: (tg) => (tg === 'pane' ? 'Swap with this pane' : undefined),
        drop,
      },
    );
    // The macOS menu bar can shift the page under a stationary pointer.
    pointer('pointermove', 10, -24, 10);
    expect(document.querySelector('.drag-ghost')).toBeNull();
    pointer('pointermove', 150, 40);
    expect(document.querySelector('.drag-ghost')?.textContent).toBe('zsh');
    expect(hint()?.hidden).toBe(false);
    expect(hint()?.textContent).toBe('Swap with this pane');
    // Under the ghost (its corner 12 px right of the pointer).
    expect(hint()?.style.transform).toMatch(/^translate\(162px, /);
    // A target the marker says enough about: no line (coalesced to next animation frame).
    pointer('pointermove', 80, 40);
    vi.advanceTimersToNextFrame();
    expect(hint()?.hidden).toBe(true);
    // Pending move is flushed on pointerup even before the next frame.
    pointer('pointermove', 150, 40);
    pointer('pointerup', 150, 40);
    expect(hint()?.hidden).toBe(true);
    await act(async () => {});
    expect(drop).toHaveBeenCalledWith('pane');
  });

  it('coalesces pointermove to rAF, caches ghost/hint measurements, and transforms .drop-marker', () => {
    vi.useFakeTimers();
    let ghostHeightReads = 0;
    let hintWidthReads = 0;
    const find = vi.fn((x: number) => (x > 150 ? 'right' : 'left'));
    trackDrag<'left' | 'right'>(
      { clientX: 10, clientY: 10, screenX: 10, screenY: 10, pointerId: 1 },
      {
        label: 'zsh',
        find,
        marker: (tg) => ({
          box: tg === 'left' ? { left: 0, top: 0, width: 200, height: 100 } : { left: 200, top: 0, width: 200, height: 100 },
          zone: tg,
        }),
        describe: (tg) => (tg === 'left' ? 'Move left' : 'Move right'),
        drop: async () => {},
      },
    );
    pointer('pointermove', 60, 40);
    const ghost = document.querySelector<HTMLElement>('.drag-ghost')!;
    const marker = document.querySelector<HTMLElement>('.drop-marker')!;
    const hintEl = hint()!;
    expect(marker.style.transform).toMatch(/^translate3d\(0px, 0px, 0(px)?\)$/);
    expect(marker.style.left).toBe('');
    expect(marker.style.top).toBe('');

    Object.defineProperty(ghost, 'offsetHeight', {
      configurable: true,
      get: () => {
        ghostHeightReads++;
        return 24;
      },
    });
    Object.defineProperty(hintEl, 'offsetWidth', {
      configurable: true,
      get: () => {
        hintWidthReads++;
        return 90;
      },
    });
    const animate = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);
    marker.animate = animate;

    // 10 rapid moves within one frame over the same zone: coalesced into 1 update,
    // 0 additional offsetHeight/offsetWidth reads because text did not change.
    find.mockClear();
    for (let i = 0; i < 10; i++) pointer('pointermove', 60 + i * 2, 40 + i);
    expect(find).not.toHaveBeenCalled();
    vi.advanceTimersToNextFrame();
    expect(find).toHaveBeenCalledTimes(1);
    expect(ghostHeightReads).toBe(0);
    expect(hintWidthReads).toBe(0);
    expect(animate).not.toHaveBeenCalled();

    // Crossing into a new zone updates marker via compositor transform + WAAPI scale,
    // and re-measures hint once because its text changed.
    pointer('pointermove', 220, 40);
    vi.advanceTimersToNextFrame();
    expect(marker.style.transform).toMatch(/^translate3d\(200px, 0px, 0(px)?\)$/);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(hintWidthReads).toBe(1);
    expect(ghostHeightReads).toBe(0);
    pointer('pointercancel', 220, 40);
  });

  it('cancels trackDrag and removes body.dragging on window blur or pagehide', () => {
    for (const evName of ['blur', 'pagehide'] as const) {
      const drop = vi.fn(async () => {});
      const end = vi.fn();
      trackDrag(
        { clientX: 0, clientY: 0, screenX: 0, screenY: 0, pointerId: 1 },
        { label: 'tab', find: () => 't1', marker: () => undefined, drop, end },
      );
      pointer('pointermove', 30, 30);
      expect(document.body.classList.contains('dragging')).toBe(true);
      expect(document.querySelector('.drag-ghost')).not.toBeNull();
      window.dispatchEvent(new Event(evName));
      expect(document.body.classList.contains('dragging')).toBe(false);
      expect(document.querySelector('.drag-ghost')).toBeNull();
      expect(drop).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledWith(undefined);
    }
  });

  it('looks past the fixed body cursor shield via elementsFromPoint', () => {
    const target = document.createElement('div');
    document.body.append(target);
    const origFrom = document.elementFromPoint;
    const origAll = document.elementsFromPoint;
    try {
      document.elementFromPoint = () => document.body;
      document.elementsFromPoint = () => [document.body, target, document.documentElement];
      expect(elementAtPoint(50, 50, document)).toBe(target);
      document.elementFromPoint = () => target;
      expect(elementAtPoint(50, 50, document)).toBe(target);
    } finally {
      document.elementFromPoint = origFrom;
      document.elementsFromPoint = origAll;
    }
  });

  it('names what a pane’s drop does by its target', () => {
    const rect = new DOMRect();
    expect(paneDropText({ kind: 'pane', pane: 'p', zone: 'center', rect })).toBe('drop.swap');
    expect(paneDropText({ kind: 'pane', pane: 'p', zone: 'left', rect })).toBe('drop.moveHere');
    expect(paneDropText({ kind: 'tab', ws: 'w', focused: 'p', rect })).toBe('drop.intoTab');
    expect(paneDropText({ kind: 'newTab', ws: 'w', rect })).toBe('drop.newTab');
    expect(paneDropText({ kind: 'workspace', ws: 'w', rect })).toBe('drop.toWorkspace');
  });
});

it.each(['x', 'y'] as const)('scrolls along %s and updates the marker until the pointer leaves the edge', (axis) => {
  vi.useFakeTimers();
  const horizontal = axis === 'x';
  const rect = horizontal ? new DOMRect(100, 0, 400, 30) : new DOMRect(0, 100, 30, 400);
  const point = (at: number, across = 15): [number, number] => (horizontal ? [at, across] : [across, at]);
  const speed = (at: number, across?: number) => edgeScroll(rect, ...point(at, across), axis);
  expect(speed(495, 60)).toBe(0);
  expect(speed(520)).toBeGreaterThan(speed(480));
  const parent = document.createElement('div');
  parent.className = 'tabbar';
  const list = parent.appendChild(document.createElement('div'));
  list.className = horizontal ? 'tabbar-tabs' : 'sidebar-scroll';
  list.getBoundingClientRect = () => rect;
  document.body.append(parent);
  const key = horizontal ? 'scrollLeft' : 'scrollTop';
  const find = vi.fn(() => 1);
  const [x, y] = point(300);
  trackDrag(
    { clientX: x, clientY: y, screenX: x, screenY: y, pointerId: 1 },
    { label: 'row', find, marker: () => undefined, drop: async () => {} },
  );
  const hold = (at: number) => {
    pointer('pointermove', ...point(at));
    vi.advanceTimersByTime(160);
    return list[key];
  };
  const end = hold(495);
  expect(end).toBeGreaterThan(50);
  expect(find.mock.calls.length).toBeGreaterThan(5);
  const start = hold(105);
  expect(start).toBeLessThan(end);
  expect(hold(300)).toBe(start);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(document.querySelector('.drag-ghost')).toBeNull();
});

const box = (left: number, width: number) => ({ left, top: 10, width, height: 20 });

describe('insertSlot', () => {
  // Three tabs at 0-100, 100-200, 200-300.
  const boxes = [box(0, 100), box(100, 100), box(200, 100)];
  it('maps a position to the slot nearest to it', () => {
    expect(insertSlot(boxes, 2, 20, 20, 'x')?.index).toBe(0);
    expect(insertSlot(boxes, 2, 120, 20, 'x')?.index).toBe(1);
    expect(insertSlot(boxes, 0, 260, 20, 'x')?.index).toBe(3);
    expect(insertSlot(boxes, 0, 900, 20, 'x')?.index).toBe(3);
    expect(insertSlot(boxes, 2, -50, 20, 'x')?.index).toBe(0);
  });
  it('has no slot on either side of the dragged item', () => {
    expect(insertSlot(boxes, 1, 120, 20, 'x')).toBeUndefined();
    expect(insertSlot(boxes, 1, 180, 20, 'x')).toBeUndefined();
    expect(insertSlot(boxes, 0, 20, 20, 'x')).toBeUndefined();
    expect(insertSlot(boxes, 2, 260, 20, 'x')).toBeUndefined();
    expect(insertSlot([], 0, 5, 20, 'x')).toBeUndefined();
  });
  it('puts the bar on the boundary', () => {
    expect(insertSlot(boxes, 2, 120, 20, 'x')?.box).toEqual({ left: 99, top: 10, width: 2, height: 20 });
    expect(insertSlot(boxes, 0, 290, 20, 'x')?.box).toEqual({ left: 299, top: 10, width: 2, height: 20 });
    const rows = [
      { left: 0, top: 0, width: 200, height: 30 },
      { left: 0, top: 34, width: 200, height: 30 },
    ];
    expect(insertSlot(rows, 1, 100, 5, 'y')).toEqual({ index: 0, box: { left: 0, top: -1, width: 200, height: 2 } });
    expect(insertSlot(rows, 0, 100, 60, 'y')).toEqual({ index: 2, box: { left: 0, top: 63, width: 200, height: 2 } });
  });
  it('picks the row under the pointer when tabs wrap', () => {
    // Tabs 0-2 on a first row, 3-4 on a second.
    const at = (left: number, top: number) => ({ left, top, width: 100, height: 28 });
    const wrapped = [at(0, 0), at(100, 0), at(200, 0), at(0, 31), at(100, 31)];
    // Within the second row, indexes count the whole list.
    expect(insertSlot(wrapped, 0, 120, 40, 'x')).toEqual({ index: 4, box: { left: 99, top: 31, width: 2, height: 28 } });
    expect(insertSlot(wrapped, 0, 5, 40, 'x')).toEqual({ index: 3, box: { left: -1, top: 31, width: 2, height: 28 } });
    expect(insertSlot(wrapped, 0, 290, 40, 'x')).toEqual({ index: 5, box: { left: 199, top: 31, width: 2, height: 28 } });
    // The end of the first row is the same slot, drawn on that row.
    expect(insertSlot(wrapped, 4, 290, 10, 'x')).toEqual({ index: 3, box: { left: 299, top: 0, width: 2, height: 28 } });
    expect(insertSlot(wrapped, 2, 290, 10, 'x')).toBeUndefined();
    expect(insertSlot(wrapped, 2, 5, 40, 'x')).toBeUndefined();
    // Outside the rows, the nearest row counts.
    expect(insertSlot(wrapped, 0, 120, 300, 'x')?.index).toBe(4);
    expect(insertSlot(wrapped, 4, 120, -50, 'x')?.index).toBe(1);
  });
});

describe('near', () => {
  const list = (r: { left: number; top: number; width: number; height: number }) => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ ...r, right: r.left + r.width, bottom: r.top + r.height }) as DOMRect;
    return el;
  };

  it('takes any position along a tab bar but only near a workspace list', () => {
    const tabs = list({ left: 100, top: 0, width: 300, height: 30 });
    expect(near(tabs, '.tab', 'data-tab-id', 900, 10, 'x')).toBeDefined();
    expect(near(tabs, '.tab', 'data-tab-id', 200, 80, 'x')).toBeUndefined();
    const ws = list({ left: 0, top: 100, width: 200, height: 100 });
    expect(near(ws, '.ws', 'data-ws-id', 50, 210, 'y')).toBeDefined();
    // Over the next machine's list.
    expect(near(ws, '.ws', 'data-ws-id', 50, 400, 'y')).toBeUndefined();
    expect(near(ws, '.ws', 'data-ws-id', 400, 150, 'y')).toBeUndefined();
  });
});

describe('dropZone', () => {
  const r = { left: 100, top: 100, width: 200, height: 100 };
  it('swaps in the middle and moves to the nearest edge elsewhere', () => {
    expect(dropZone(r, 200, 150)).toBe('center');
    expect(dropZone(r, 105, 150)).toBe('left');
    expect(dropZone(r, 295, 150)).toBe('right');
    expect(dropZone(r, 200, 102)).toBe('top');
    expect(dropZone(r, 200, 198)).toBe('bottom');
    // Near a corner, the closer edge (relative to the pane's size) wins.
    expect(dropZone(r, 110, 190)).toBe('left');
  });
});
