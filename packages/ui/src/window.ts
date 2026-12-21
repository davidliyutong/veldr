import { createContext, useContext } from 'react';
import type { StoreApi, UseBoundStore } from 'zustand';

import { mainWindow } from '@workspace/client-core/window';
export const WindowContext = createContext<Window | undefined>(undefined);
export { mainWindow };
export function useWindow(): Window {
  return useContext(WindowContext) ?? mainWindow();
}

// Native menus and keyboard listeners enter with an explicit target. Async
// actions must capture that target before yielding, just like pane identity.
let command: Window | undefined;
export function inWindow<T>(target: Window, run: () => T): T {
  const before = command;
  command = target;
  try {
    return run();
  } finally {
    command = before;
  }
}
const dispatches = new Set<Event>();
export function commandWindow(): Window & typeof globalThis {
  if (command) return command as Window & typeof globalThis;
  let target = mainWindow();
  for (const event of dispatches) {
    if (!event.eventPhase) dispatches.delete(event);
    else
      target =
        (event.currentTarget as Node | null)?.ownerDocument?.defaultView ??
        (event.target as Node | null)?.ownerDocument?.defaultView ??
        target;
  }
  return target;
}
// One workbench can keep several documents visible. Shared services
// subscribe once, including windows attached after plugin activation.
const watchers = new Set<(target: Window) => () => void>();
const attached = new Map<Window, Map<(target: Window) => () => void, () => void>>();
export function workbenchWindows() {
  return mainWindow() ? [mainWindow(), ...attached.keys()] : [];
}
export function followWindows(attach: (target: Window) => () => void) {
  const watch = (target: Window) => attach(target);
  watchers.add(watch);
  const stop = mainWindow() ? watch(mainWindow()) : undefined;
  for (const [target, subs] of attached) subs.set(watch, watch(target));
  return () => {
    if (!watchers.delete(watch)) return;
    stop?.();
    for (const subs of attached.values()) {
      subs.get(watch)?.();
      subs.delete(watch);
    }
  };
}
export function trackWindow(target: Window) {
  const subs = new Map<(target: Window) => () => void, () => void>();
  attached.set(target, subs);
  for (const watch of watchers) subs.set(watch, watch(target));
  const events = [
    'keydown',
    'keyup',
    'click',
    'contextmenu',
    'pointerdown',
    'pointerup',
    'pointermove',
    'mousedown',
    'mouseup',
    'focusin',
    'input',
    'change',
    'submit',
    'dragstart',
    'dragenter',
    'dragover',
    'dragleave',
    'dragend',
    'copy',
    'cut',
    'paste',
    'pointercancel',
    'lostpointercapture',
    'drop',
    'wheel',
  ];
  let scheduled = false;
  const enter = (event: Event) => {
    dispatches.add(event);
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      for (const event of dispatches) if (!event.eventPhase) dispatches.delete(event);
    }, 0);
  };
  for (const name of events) target.addEventListener(name, enter, true);
  return () => {
    for (const name of events) target.removeEventListener(name, enter, true);
    attached.delete(target);
    for (const off of subs.values()) off();
    subs.clear();
  };
}

export function windowLocal<T>(create: (target: Window) => T) {
  const values = new WeakMap<Window, T>();
  return (target: Window = commandWindow()) => {
    const key = target ?? globalThis;
    if (!values.has(key)) values.set(key, create(target));
    return values.get(key)!;
  };
}

export function windowStore<T>(make: (target: Window) => UseBoundStore<StoreApi<T>>) {
  const local = windowLocal(make);
  function useLocal<U = T>(select?: (s: T) => U): U {
    const store = local(useWindow());
    return select ? store(select) : (store() as unknown as U);
  }
  return Object.assign(useLocal, {
    getState: () => local().getState(),
    setState: (next: Partial<T>) => local().setState(next),
    subscribe: (listener: (s: T, prev: T) => void) => local().subscribe(listener),
    forWindow: local,
  });
}

export function isDomNode(value: unknown): value is Node {
  return !!value && typeof value === 'object' && 'nodeType' in value && typeof value.nodeType === 'number';
}
export function isDomElement(value: unknown): value is Element {
  return isDomNode(value) && value.nodeType === 1;
}
export function isHtmlElement(value: unknown): value is HTMLElement {
  return isDomElement(value) && value.namespaceURI === 'http://www.w3.org/1999/xhtml';
}
export function isTag<T extends keyof HTMLElementTagNameMap>(value: unknown, tag: T): value is HTMLElementTagNameMap[T] {
  return isHtmlElement(value) && value.localName === tag;
}
