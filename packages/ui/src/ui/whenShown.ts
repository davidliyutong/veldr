// Visibility-gated external store subscription for keepMounted panels and panes.
import { useCallback, useRef, useSyncExternalStore } from 'react';

/** Minimal store contract satisfied by Zustand stores and custom subscribe/getState stores. */
export interface SubscribableStore<S> {
  getState(): S;
  subscribe(listener: () => void): () => void;
}

const NOOP_SUB = () => () => {};

interface SnapshotCache<T> {
  hasValue: boolean;
  value: T;
}

/** Subscribes to a store slice only while `shown` is true.
 * While `!shown`, unsubscribes (`NOOP_SUB`) and returns the frozen last cached
 * snapshot so hidden `keepMounted` panels/panes incur zero store-driven
 * re-renders while preserving DOM and scroll state. When `shown` flips
 * `false -> true`, `useSyncExternalStore` synchronously reconciles to the
 * latest store state in a single render. */
export function useWhenShown<S, T>(
  store: SubscribableStore<S>,
  selector: (state: S) => T,
  shown: boolean,
  equals: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<SnapshotCache<T>>({ hasValue: false, value: undefined as T });
  const subscribeStore = useCallback((onStoreChange: () => void) => store.subscribe(onStoreChange), [store]);
  const subscribe = shown ? subscribeStore : NOOP_SUB;
  const getSnapshot = () => {
    const cache = cacheRef.current;
    if (!shown && cache.hasValue) return cache.value;
    const next = selector(store.getState());
    if (cache.hasValue && equals(cache.value, next)) return cache.value;
    cache.hasValue = true;
    cache.value = next;
    return next;
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
