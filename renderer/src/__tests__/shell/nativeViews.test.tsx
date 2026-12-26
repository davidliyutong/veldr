// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { besideFloat, nativeViewsFor, resetNativeViews } from '../../lib/nativeViews';
import { registerFloat, resetOverlays, useFloatSurface, useOverlay } from '@workspace/ui/overlay';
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
  resetOverlays();
  document.body.replaceChildren();
  vi.restoreAllMocks();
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

it('ignores #root DOM mutations and data-float="hint" tooltips with zero float scans or flushes', async () => {
  const { register, coordinator, events } = slots();
  const appRoot = document.createElement('div');
  appRoot.id = 'root';
  document.body.append(appRoot);

  const handle = register('view');
  await Promise.resolve();
  expect(events.splice(0)).toEqual([['view', visible]]);

  const qsaSpy = vi.spyOn(document, 'querySelectorAll');
  const flushSpy = vi.spyOn(coordinator, 'scheduleFlush');

  // Heavy DOM churn inside #root (e.g. chat streaming, terminal/list updates)
  // triggers zero MutationObserver callbacks, zero querySelectorAll scans, and zero flushes.
  for (let i = 0; i < 20; i++) {
    const node = document.createElement('div');
    node.textContent = `chunk-${i}`;
    appRoot.append(node);
    node.setAttribute('data-state', 'streaming');
    node.remove();
  }
  await Promise.resolve();
  expect(qsaSpy).not.toHaveBeenCalled();
  expect(flushSpy).not.toHaveBeenCalled();
  expect(events).toEqual([]);

  // A Tooltip (data-float="hint") portaled to document.body and registered with useOverlay
  // triggers zero float flushes or observer rebuilds.
  const tipHost = document.createElement('div');
  appRoot.append(tipHost);
  const tipRoot = createRoot(tipHost);
  function HintProbe() {
    const o = useOverlay<HTMLDivElement>({ layer: 'tooltip', onClose: () => {} });
    return createElement('div', { ref: o.ref, 'data-float': 'hint' }, 'tooltip');
  }
  await act(async () => tipRoot.render(createElement(HintProbe)));
  const bodyHint = document.createElement('div');
  bodyHint.setAttribute('data-float', 'hint');
  bodyHint.getBoundingClientRect = () => DOMRect.fromRect(visible);
  document.body.append(bodyHint);
  await Promise.resolve();
  expect(qsaSpy).not.toHaveBeenCalled();
  expect(flushSpy).not.toHaveBeenCalled();
  expect(events).toEqual([]);

  bodyHint.remove();
  await act(async () => tipRoot.unmount());
  await Promise.resolve();
  expect(flushSpy).not.toHaveBeenCalled();
  handle.dispose();
});

it('tracks occlusion for useFloatSurface and registerFloat inside #root without document.body subtree observation', async () => {
  const { register, coordinator, events } = slots();
  const appRoot = document.createElement('div');
  appRoot.id = 'root';
  document.body.append(appRoot);

  const handle = register('view');
  await Promise.resolve();
  expect(events.splice(0)).toEqual([['view', visible]]);

  const qsaSpy = vi.spyOn(document, 'querySelectorAll');
  const host = document.createElement('div');
  appRoot.append(host);
  const root = createRoot(host);
  let surfaceEl: HTMLDivElement | null = null;

  function Surface({ active }: { active: boolean }) {
    const floatRef = useFloatSurface<HTMLDivElement>(active);
    return createElement('div', {
      ref: (el: HTMLDivElement | null) => {
        surfaceEl = el;
        floatRef(el);
      },
      'data-float': active ? '' : undefined,
    });
  }

  await act(async () => root.render(createElement(Surface, { active: false })));
  surfaceEl!.getBoundingClientRect = () => DOMRect.fromRect({ x: 100, y: 100, width: 200, height: 150 });
  coordinator.flushNow();
  expect(events).toEqual([]);

  // Activating useFloatSurface notifies the coordinator and occludes the native view without querySelectorAll.
  await act(async () => root.render(createElement(Surface, { active: true })));
  coordinator.flushNow();
  expect(events.splice(0)).toEqual([['view', null]]);
  expect(qsaSpy).not.toHaveBeenCalled();

  // Deactivating restores the native view.
  await act(async () => root.render(createElement(Surface, { active: false })));
  coordinator.flushNow();
  expect(events.splice(0)).toEqual([['view', visible]]);

  // Imperative registerFloat works identically for nested non-body elements.
  const nested = document.createElement('div');
  nested.dataset.float = '';
  nested.getBoundingClientRect = () => DOMRect.fromRect({ x: 50, y: 50, width: 300, height: 200 });
  appRoot.append(nested);
  const off = registerFloat(nested);
  coordinator.flushNow();
  expect(events.splice(0)).toEqual([['view', null]]);
  off();
  coordinator.flushNow();
  expect(events.splice(0)).toEqual([['view', visible]]);
  expect(qsaSpy).not.toHaveBeenCalled();

  await act(async () => root.unmount());
  handle.dispose();
});
