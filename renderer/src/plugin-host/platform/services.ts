import { useCallback, useSyncExternalStore } from 'react';
import type { ReadonlyServiceStore } from './contracts';
import { createServiceRegistry, type ServiceReader, type ServiceRegistry, type ServiceToken } from '@workspace/services';
export * from '@workspace/services';

/** Global cross-plugin service registry singleton. */
export const serviceRegistry: ServiceRegistry = createServiceRegistry();

/** Resolves a service from the global registry, awaiting any lazy
 * `onService:<id>` activation if not yet registered. */
export function resolveService<T>(token: ServiceToken<T>, registry: ServiceReader = serviceRegistry): Promise<T | undefined> {
  return registry.resolve(token);
}

/** An absent token leaves the provider dormant until the consumer needs it. */
export function useService<T>(
  token: ServiceToken<T> | undefined,
  registry: ServiceReader = serviceRegistry,
  signal?: AbortSignal,
): T | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!token || signal?.aborted) return () => {};
      const off = registry.subscribe(token, onStoreChange, true);
      const abort = () => {
        off();
        onStoreChange();
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (!registry.has(token)) registry.request(token);
      return () => {
        signal?.removeEventListener('abort', abort);
        off();
      };
    },
    [registry, token, signal],
  );
  const getSnapshot = useCallback(() => (token && !signal?.aborted ? registry.binding(token) : undefined), [registry, token, signal]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)?.impl;
}

/** Follow a service's current store even while the provider is absent or replaced. */
export function useServiceValue<S, T>(store: ReadonlyServiceStore<S> | undefined, select: (state: S) => T): T | undefined {
  return useSyncExternalStore(
    useCallback((notify) => store?.subscribe(notify) ?? (() => {}), [store]),
    () => store && select(store.getState()),
    () => undefined,
  );
}
