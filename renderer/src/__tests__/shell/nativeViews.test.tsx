// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { besideFloat, nativeViewsFor, resetNativeViews } from '../../lib/nativeViews';
import type { ViewRect } from '../../host';

it('keeps the larger part of a slot beside an edge float, and hides under one that leaves less than half', () => {
  const slot = { x: 100, y: 80, width: 600, height: 400 };
  const at = (x: number, y: number, w: number, h: number) => ({ left: x, top: y, right: x + w, bottom: y + h, edge: true });
  // Not over the slot: the slot.
  expect(besideFloat(slot, at(0, 0, 50, 50))).toBe(slot);
  // A toast in the bottom right corner: what is above it.
  expect(besideFloat(slot, at(460, 420, 230, 40))).toEqual({ x: 100, y: 80, width: 600, height: 340 });
  // One down the left edge: what is right of it.
  expect(besideFloat(slot, at(100, 80, 120, 400))).toEqual({ x: 220, y: 80, width: 480, height: 400 });
  // One in the middle leaves less than half on every side.
  expect(besideFloat(slot, at(300, 200, 200, 160))).toBeNull();
});

const visible = { x: 0, y: 40, width: 800, height: 600 };

function slots() {
  const panel = document.createElement('div');
  const other = document.createElement('div');
  document.body.append(panel, other);
  panel.getBoundingClientRect = other.getBoundingClientRect = () => DOMRect.fromRect(visible);
  const coordinator = nativeViewsFor(document);
  const events: [string, ViewRect | null][] = [];
  const register = (tag: string, el = panel) => coordinator.register(el === panel ? 'a' : 'b', el, (rect) => events.push([tag, rect]));
  return { panel, other, register, coordinator, events };
}

afterEach(() => {
  resetNativeViews();
  document.body.replaceChildren();
});

it('places the incoming view before hiding the outgoing one in the same pre-paint microtask', async () => {
  const { register, other, events } = slots();
  const first = register('a');
  await Promise.resolve();
  expect(events.splice(0)).toEqual([['a', visible]]);
  first.dispose();
  const second = register('b', other);
  expect(events).toEqual([]);
  await Promise.resolve();
  expect(events).toEqual([
    ['b', visible],
    ['a', null],
  ]);
  second.dispose();
});

it('rechecks a replacement slot and sends a hide only to its current owner', async () => {
  const { register, panel, other, coordinator, events } = slots();
  const first = register('initial');
  await Promise.resolve();
  expect(events.splice(0)).toEqual([['initial', visible]]);
  other.setAttribute('data-float', '');
  first.dispose();
  const obscured = register('obscured');
  await Promise.resolve();
  expect(events.splice(0)).toEqual([['obscured', null]]);
  other.removeAttribute('data-float');
  coordinator.flushNow();
  expect(events.splice(0)).toEqual([['obscured', visible]]);

  // Replace in place without disposing the previous handle.
  panel.getBoundingClientRect = () => new DOMRect();
  const collapsed = register('collapsed');
  await Promise.resolve();
  expect(events.splice(0)).toEqual([['collapsed', null]]);
  panel.getBoundingClientRect = other.getBoundingClientRect;
  coordinator.flushNow();
  expect(events.splice(0)).toEqual([['collapsed', visible]]);

  collapsed.dispose();
  const last = register('same position');
  await Promise.resolve();
  expect(events).toEqual([]);
  obscured.dispose();
  last.dispose();
  await Promise.resolve();
  expect(events).toEqual([['same position', null]]);
});

it('drops an outgoing measurement if the incoming placement replaced its owner', async () => {
  const { panel, other, coordinator, events } = slots();
  const hide = () => events.push(['obsolete', null]);
  coordinator.register('incoming', other, () => {
    coordinator.register('outgoing', panel, (rect) => events.push(['replacement', rect]));
  });
  coordinator.register('outgoing', panel, hide);
  await Promise.resolve();
  expect(events).toEqual([]);
  await Promise.resolve();
  expect(events).toEqual([['replacement', visible]]);
});
