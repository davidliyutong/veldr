// Typed cross-plugin Service Registry: decouples plugins from importing each
// other directly, supports deterministic lifecycle cleanup via Disposables,
// reactive React consumption via useSyncExternalStore, and lazy onService:<id>
// activation triggers.
import { useCallback, useSyncExternalStore } from 'react';
import { toDisposable, type Disposable } from './disposable';

declare const SERVICE_TYPE: unique symbol;

/** Phantom-typed identifier for a service in ServiceRegistry. */
export interface ServiceToken<T> {
  readonly id: string;
  readonly [SERVICE_TYPE]?: T;
}

/** Creates an immutable typed ServiceToken for cross-plugin service lookup. */
export function createServiceToken<T>(id: string): ServiceToken<T> {
  if (!id || !id.trim()) throw new Error('createServiceToken: id must be a non-empty string');
  return Object.freeze({ id }) as ServiceToken<T>;
}

export type ServiceActivator = () => void | Promise<void>;

export interface ServiceRegistry {
  /** Registers an implementation for token and notifies subscribers; disposing
   * removes this registration if it is still active. */
  provide<T>(token: ServiceToken<T>, impl: T): Disposable;
  /** Returns the active implementation for token, triggering any registered
   * lazy activation hooks (onService:<id>) when not yet provided. */
  get<T>(token: ServiceToken<T>): T | undefined;
  /** Pure read of the current implementation without triggering activation. */
  peek<T>(token: ServiceToken<T>): T | undefined;
  /** Async variant of get(): awaits any in-flight lazy activation hooks
   * (`onService:<id>`) before returning the active implementation or undefined
   * when no enabled provider registers it. */
  resolve<T>(token: ServiceToken<T>): Promise<T | undefined>;
  /** Whether an implementation is currently registered for token. */
  has<T>(token: ServiceToken<T>): boolean;
  /** Subscribes to provider changes for token; returns an unsubscribe fn. */
  subscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): () => void;
  /** Registers a lazy activator called when token is requested while absent. */
  onServiceRequest<T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable;
  /** Explicitly triggers lazy activation hooks for token if absent. */
  request<T>(token: ServiceToken<T>): void;
  /** React hook subscribing to token via useSyncExternalStore and lazily
   * requesting activation if absent on mount. */
  useService<T>(token: ServiceToken<T>): T | undefined;
  /** Sets a fallback activator invoked with token.id whenever any unprovided
   * service is requested (used by PluginHost for `onService:<id>`). */
  setDefaultActivator(activator: ((serviceId: string) => void | Promise<void>) | undefined): void;
  /** Clears all providers, listeners, and request hooks (for tests). */
  clear(): void;
}

interface ProviderEntry {
  impl: unknown;
}

interface ActivatorEntry {
  fn: ServiceActivator;
  pending?: Promise<void>;
}

/** Creates an isolated ServiceRegistry instance (used for tests and the global
 * singleton). */
export function createServiceRegistry(): ServiceRegistry {
  const providers = new Map<string, ProviderEntry>();
  const listeners = new Map<string, Set<(impl: unknown) => void>>();
  const activators = new Map<string, Set<ActivatorEntry>>();
  const activeRequests = new Set<string>();
  const defaultPending = new Map<string, Promise<void>>();
  let defaultActivator: ((serviceId: string) => void | Promise<void>) | undefined;

  const notify = (id: string, impl: unknown) => {
    const subs = listeners.get(id);
    if (!subs || subs.size === 0) return;
    for (const fn of [...subs]) {
      try {
        fn(impl);
      } catch (err) {
        console.warn(`ServiceRegistry: subscriber for ${id} threw`, err);
      }
    }
  };

  const triggerRequest = (id: string): Promise<void> | undefined => {
    if (providers.has(id)) return undefined;
    const wait: Promise<void>[] = [];
    if (activeRequests.has(id)) {
      const existing = activators.get(id);
      if (existing) for (const e of existing) if (e.pending) wait.push(e.pending);
      const dp = defaultPending.get(id);
      if (dp) wait.push(dp);
      return wait.length ? Promise.all(wait).then(() => undefined) : undefined;
    }
    activeRequests.add(id);
    try {
      const registered = activators.get(id);
      if (registered && registered.size > 0) {
        for (const entry of [...registered]) {
          if (providers.has(id)) break;
          if (entry.pending) {
            wait.push(entry.pending);
            continue;
          }
          try {
            const res = entry.fn();
            if (res && typeof (res as PromiseLike<void>).then === 'function') {
              const p = Promise.resolve(res)
                .catch((err) => console.warn(`ServiceRegistry: activator for ${id} failed`, err))
                .finally(() => {
                  if (entry.pending === p) entry.pending = undefined;
                });
              entry.pending = p;
              wait.push(p);
            }
          } catch (err) {
            console.warn(`ServiceRegistry: activator for ${id} threw`, err);
          }
        }
      }
      if (!providers.has(id) && defaultActivator) {
        const curDefault = defaultPending.get(id);
        if (curDefault) {
          wait.push(curDefault);
        } else {
          try {
            const res = defaultActivator(id);
            if (res && typeof (res as PromiseLike<void>).then === 'function') {
              const p = Promise.resolve(res)
                .catch((err) => console.warn(`ServiceRegistry: default activator for ${id} failed`, err))
                .finally(() => {
                  if (defaultPending.get(id) === p) defaultPending.delete(id);
                });
              defaultPending.set(id, p);
              wait.push(p);
            }
          } catch (err) {
            console.warn(`ServiceRegistry: default activator for ${id} threw`, err);
          }
        }
      }
    } finally {
      activeRequests.delete(id);
    }
    return wait.length ? Promise.all(wait).then(() => undefined) : undefined;
  };

  const registry: ServiceRegistry = {
    provide<T>(token: ServiceToken<T>, impl: T): Disposable {
      const prev = providers.get(token.id)?.impl;
      const entry: ProviderEntry = { impl };
      providers.set(token.id, entry);
      if (!Object.is(prev, impl)) notify(token.id, impl);
      return toDisposable(() => {
        if (providers.get(token.id) !== entry) return;
        providers.delete(token.id);
        notify(token.id, undefined);
      });
    },

    get<T>(token: ServiceToken<T>): T | undefined {
      const existing = providers.get(token.id);
      if (existing) return existing.impl as T;
      triggerRequest(token.id);
      return providers.get(token.id)?.impl as T | undefined;
    },

    peek<T>(token: ServiceToken<T>): T | undefined {
      return providers.get(token.id)?.impl as T | undefined;
    },

    async resolve<T>(token: ServiceToken<T>): Promise<T | undefined> {
      const existing = providers.get(token.id);
      if (existing) return existing.impl as T;
      await triggerRequest(token.id);
      return providers.get(token.id)?.impl as T | undefined;
    },

    has<T>(token: ServiceToken<T>): boolean {
      return providers.has(token.id);
    },

    subscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): () => void {
      let subs = listeners.get(token.id);
      if (!subs) {
        subs = new Set();
        listeners.set(token.id, subs);
      }
      const wrapped = fn as (impl: unknown) => void;
      subs.add(wrapped);
      return () => {
        const cur = listeners.get(token.id);
        if (!cur) return;
        cur.delete(wrapped);
        if (cur.size === 0) listeners.delete(token.id);
      };
    },

    onServiceRequest<T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable {
      let set = activators.get(token.id);
      if (!set) {
        set = new Set();
        activators.set(token.id, set);
      }
      const entry: ActivatorEntry = { fn: activator };
      set.add(entry);
      return toDisposable(() => {
        const cur = activators.get(token.id);
        if (!cur) return;
        cur.delete(entry);
        if (cur.size === 0) activators.delete(token.id);
      });
    },

    request<T>(token: ServiceToken<T>): void {
      triggerRequest(token.id);
    },

    useService<T>(token: ServiceToken<T>): T | undefined {
      return useService(token, registry);
    },

    setDefaultActivator(activator: ((serviceId: string) => void | Promise<void>) | undefined): void {
      defaultActivator = activator;
      defaultPending.clear();
    },

    clear(): void {
      const ids = [...providers.keys()];
      providers.clear();
      for (const id of ids) notify(id, undefined);
      listeners.clear();
      activators.clear();
      activeRequests.clear();
      defaultPending.clear();
    },
  };

  return registry;
}

/** Global cross-plugin service registry singleton. */
export const serviceRegistry: ServiceRegistry = createServiceRegistry();

/** Resolves a service from the global registry, awaiting any lazy
 * `onService:<id>` activation if not yet registered. */
export function resolveService<T>(token: ServiceToken<T>, registry: ServiceRegistry = serviceRegistry): Promise<T | undefined> {
  return registry.resolve(token);
}

/** React hook consuming a typed service via useSyncExternalStore. Lazily
 * requests `onService:<id>` activation when mounted and unprovided. */
export function useService<T>(token: ServiceToken<T>, registry: ServiceRegistry = serviceRegistry): T | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const off = registry.subscribe(token, () => onStoreChange());
      if (!registry.has(token)) registry.request(token);
      return off;
    },
    [registry, token],
  );
  const getSnapshot = useCallback(() => registry.peek(token), [registry, token]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
