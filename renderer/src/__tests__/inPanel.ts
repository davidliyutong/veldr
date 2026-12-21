// A panel's body under a header, as RightBar draws it: what the body draws
// with PanelActions lands in the header's slot (data-panel-actions), before
// the body, and what it says with usePanelHeader (its actions, New, Select,
// its "⋯" menu, tabs, scope) is drawn by the kit's PanelHeader above it, so
// tests find a panel's header as users do.
import { act, createElement, useState, type ComponentType, type ReactNode } from 'react';
import { vi } from 'vitest';
import {
  createPanelHeaderStore,
  PanelActionsSlot,
  PanelHeader,
  PanelHeaderSlot,
  usePanelHeaderConfig,
  type PanelHeaderStore,
} from '@workspace/ui';

function Header({ store }: { store: PanelHeaderStore }) {
  const own = usePanelHeaderConfig(store);
  return createElement(PanelHeader, { ...own, title: 'Panel' });
}

function InPanel({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [store] = useState(createPanelHeaderStore);
  return createElement(
    'div',
    { 'data-in-panel': '' },
    createElement(Header, { store }),
    createElement('div', { 'data-panel-actions': '', ref: setSlot }),
    createElement(PanelHeaderSlot.Provider, { value: store }, createElement(PanelActionsSlot.Provider, { value: slot }, children)),
  );
}

/** Body in a panel, its header actions drawn too. */
export function inPanel(body: ComponentType, props?: Record<string, unknown>) {
  return createElement(InPanel, null, createElement(body, props));
}

/** Give action bars a width in jsdom and resize every mounted observer.
 * A test can supply the measurements specific to its fields or tabs. */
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
