// ResizeObserver + bounding-rect harness for ActionBar tests in jsdom.
import { act } from 'react';
import { vi } from 'vitest';

export function mockActionWidths(measure?: (el: HTMLElement) => number | undefined) {
  let bar = 1000;
  const observers = new Set<ResizeObserverCallback>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly cb: ResizeObserverCallback) {
        observers.add(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.cb);
      }
    },
  );
  const width = (el: HTMLElement) => {
    const measured = measure?.(el);
    if (measured !== undefined) return measured;
    if (el.classList.contains('ui-action-bar')) return bar;
    if (el.dataset.ghostIcon !== undefined) return 24;
    if (el.matches('.ui-action-custom, .ui-action-end')) return 24 * el.querySelectorAll('button').length;
    return 0;
  };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, width(this as HTMLElement), 24);
  });
  return (next = bar) =>
    act(() => {
      bar = next;
      for (const cb of [...observers]) cb([], {} as ResizeObserver);
    });
}
