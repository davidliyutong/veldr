import type { StoreApi, UseBoundStore } from 'zustand';

// Do not pass the bound store itself across the plugin boundary. A selector
// can read and subscribe, but only the owning module can replace state.
export function reader<S>(store: UseBoundStore<StoreApi<S>>) {
  return Object.assign(<T>(select: (state: Readonly<S>) => T) => store(select), {
    getState: (): Readonly<S> => store.getState(),
    subscribe: (listener: (next: Readonly<S>, previous: Readonly<S>) => void) => store.subscribe(listener),
  });
}
