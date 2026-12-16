// Typed cross-plugin Service Registry: decouples plugins from importing each
// other directly, supports deterministic lifecycle cleanup via Disposables,
// reactive React consumption via useSyncExternalStore, and lazy onService:<id>
// activation triggers.
import { useCallback, useSyncExternalStore } from 'react';
import type { ReadonlyServiceStore } from './contracts';
import { toDisposable, type Disposable } from './disposable';

declare const SERVICE_TYPE: unique symbol;

/** Phantom-typed identifier for a service in ServiceRegistry. */
export interface ServiceToken<T> {
  readonly id: string;
  readonly [SERVICE_TYPE]?: T;
  readonly pluginId: string;
}

export type ServiceActivator = () => void | Promise<void>;

export interface ServiceReader {
  /** Returns the active implementation for token, triggering any registered
   * lazy activation hooks (onService:<id>) when not yet provided. */
  get<T>(token: ServiceToken<T>): T | undefined;
  /** Pure read of the current implementation without triggering activation. */
  peek<T>(token: ServiceToken<T>): T | undefined;
  /** Identity of this publication, even if a successor reuses the same API. */
  binding<T>(token: ServiceToken<T>): ServiceBinding<T> | undefined;
  resolveBinding<T>(token: ServiceToken<T>, signal?: AbortSignal): Promise<ServiceBinding<T> | undefined>;
  /** Async variant of get(): awaits any in-flight lazy activation hooks
   * (`onService:<id>`) before returning the active implementation or undefined
   * when no enabled provider registers it. */
  resolve<T>(token: ServiceToken<T>, signal?: AbortSignal): Promise<T | undefined>;
  /** Whether an implementation is currently registered for token. */
  has<T>(token: ServiceToken<T>): boolean;
  /** Subscribes to provider changes. A mounted consumer can also request
   * activation when a provider returns. Passive observation stays lazy. */
  subscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void, requestOnRegistration?: boolean): () => void;
  /** Explicitly triggers lazy activation hooks for token if absent. */
  request<T>(token: ServiceToken<T>): void;
  /** Local counts only. Service names and implementations are private. */
  resources(): {
    providers: number;
    subscriptions: number;
    hooks: number;
    pending: number;
    waiting: number;
    oldestPendingMs: number;
    failed: number;
    retired: number;
  };
}

export interface ServiceRegistry extends ServiceReader {
  /** Disposing a registration withdraws it only if it is still current. */
  provide<T>(token: ServiceToken<T>, impl: T): Disposable;
  onServiceRequest<T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable;
  setDefaultActivator(activator: ((serviceId: string) => void | Promise<void>) | undefined): void;
  /** Clears all providers, listeners, and request hooks (for tests). */
  clear(): void;
}

type ServiceBinding<T> = Readonly<{ impl: T }>;

interface Pending {
  started: number;
  waiters: Set<() => void>;
  finish: (reason?: 'failed' | 'retired') => void;
}

type Activation =
  { kind: 'new' | 'settled' } | { kind: 'invoking' | 'waiting'; task: Pending } | { kind: 'joining'; task: Pending; detach: () => void };

type ActivatorEntry = { fn: ServiceActivator; state: Activation };
const activatorEntry = (fn: ServiceActivator): ActivatorEntry => ({ fn, state: { kind: 'new' } });

function running(entry: ActivatorEntry) {
  return 'task' in entry.state ? entry.state.task : undefined;
}

// A synchronous lookup from inside a loader must never join its own task.
function joinable(entry: ActivatorEntry) {
  const state = entry.state;
  return state.kind === 'waiting' || state.kind === 'joining' ? [state.task] : [];
}

/** Creates an isolated ServiceRegistry instance (used for tests and the global
 * singleton). */
export function createServiceRegistry(now = () => performance.now()): ServiceRegistry {
  const requests = new Set<Pending>();
  const exits = { failed: 0, retired: 0 };
  const providers = new Map<string, ServiceBinding<unknown>>();
  const waiting = new Map<string, Set<() => void>>();
  // A resolution may be waiting for the rest of an activation when its
  // first publication is withdrawn. Never pass the demand to its successor.
  function withdraw(id: string) {
    providers.delete(id);
    for (const cancel of waiting.get(id) ?? []) cancel();
  }
  type Listener = { send: (value: unknown) => void; requestOnRegistration: boolean };
  const listeners = new Map<string, Set<Listener>>();
  const dispatch = new Map<string, symbol>();
  const activators = new Map<string, Set<ActivatorEntry>>();
  const activeRequests = new Set<string>();
  const fallback = new Map<string, ActivatorEntry>();
  let defaultActivator: ((serviceId: string) => void | Promise<void>) | undefined;

  const notify = (id: string, impl: unknown) => {
    const subs = listeners.get(id);
    if (!subs || subs.size === 0) return;
    const revision = Symbol();
    dispatch.set(id, revision);
    try {
      for (const sub of [...subs]) {
        // A nested publication supersedes this dispatch even if the
        // original implementation is restored before the listener returns.
        if (dispatch.get(id) !== revision) break;
        if (!subs.has(sub)) continue;
        try {
          sub.send(impl);
        } catch (err) {
          console.warn(`ServiceRegistry: subscriber for ${id} threw`, err);
        }
      }
    } finally {
      if (dispatch.get(id) === revision) dispatch.delete(id);
    }
  };

  // One completion can depend on several hooks. Release all references
  // on cancellation, including those held by a never-settling import.
  function join(pending: Pending[], finish: () => void) {
    let left = pending.length;
    const done = () => {
      if (--left === 0) finish();
    };
    for (const request of pending) request.waiters.add(done);
    return () => {
      for (const request of pending) request.waiters.delete(done);
    };
  }

  // Install the completion handle before calling plugin code. It can
  // synchronously unregister itself, even if its import never settles.
  function start(id: string, entry: ActivatorEntry) {
    if (running(entry)) return;
    const task: Pending = {
      started: now(),
      waiters: new Set(),
      finish(reason) {
        if (running(entry) !== task) return;
        const previous = entry.state;
        entry.state = { kind: 'settled' };
        if (previous.kind === 'joining') previous.detach();
        if (fallback.get(id) === entry) fallback.delete(id);
        requests.delete(task);
        if (reason) exits[reason]++;
        for (const done of task.waiters) done();
        task.waiters.clear();
      },
    };
    requests.add(task);
    entry.state = { kind: 'invoking', task };
    const complete = () => {
      if (running(entry) !== task) return;
      // A cold activation can install the actual service loader. Join
      // only hooks still live after all synchronous registration changes.
      if (fallback.get(id) === entry && !providers.has(id)) {
        entry.state = { kind: 'invoking', task };
        const hooks = [...(activators.get(id) ?? [])];
        for (const hook of hooks) {
          if (running(entry) !== task || providers.has(id)) break;
          if (hook.state.kind === 'new' && activators.get(id)?.has(hook)) start(id, hook);
        }
        if (running(entry) !== task) return;
        const loads = hooks.flatMap(joinable);
        if (loads.length && !providers.has(id)) {
          entry.state = { kind: 'joining', task, detach: join(loads, task.finish) };
          return;
        }
      }
      task.finish();
    };
    const failed = (error: unknown) => {
      if (running(entry) !== task) return;
      console.warn(`ServiceRegistry: activator for ${id} failed`, error);
      task.finish('failed');
    };
    try {
      const result = entry.fn();
      if (!result) return complete();
      if (running(entry) === task) entry.state = { kind: 'waiting', task };
      void Promise.resolve(result).then(complete, failed);
    } catch (error) {
      failed(error);
    }
  }

  function triggerRequest(id: string) {
    // A cold loader can resume outside the original request stack. Its
    // secondary hooks already have a dispatch in progress.
    if (providers.has(id) || activeRequests.has(id) || fallback.get(id)?.state.kind === 'invoking') return;
    activeRequests.add(id);
    try {
      for (const entry of [...(activators.get(id) ?? [])]) {
        if (providers.has(id)) break;
        if (activators.get(id)?.has(entry)) start(id, entry);
      }
      const activate = defaultActivator;
      if (!providers.has(id) && activate && !fallback.has(id)) {
        const entry = activatorEntry(() => activate(id));
        fallback.set(id, entry);
        start(id, entry);
      }
    } finally {
      activeRequests.delete(id);
    }
  }

  function clearFallback() {
    for (const entry of fallback.values()) running(entry)?.finish('retired');
    fallback.clear();
  }

  const registry: ServiceRegistry = {
    provide<T>(token: ServiceToken<T>, impl: T): Disposable {
      if (providers.has(token.id)) withdraw(token.id);
      const entry = Object.freeze({ impl });
      providers.set(token.id, entry);
      notify(token.id, impl);
      return toDisposable(() => {
        if (providers.get(token.id) !== entry) return;
        withdraw(token.id);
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

    binding<T>(token: ServiceToken<T>) {
      return providers.get(token.id) as ServiceBinding<T> | undefined;
    },

    async resolve<T>(token: ServiceToken<T>, signal?: AbortSignal): Promise<T | undefined> {
      const binding = await registry.resolveBinding(token, signal);
      return !signal?.aborted && binding === registry.binding(token) ? binding?.impl : undefined;
    },

    async resolveBinding<T>(token: ServiceToken<T>, signal?: AbortSignal) {
      if (signal?.aborted) return;
      const id = token.id;
      const existing = registry.binding(token);
      if (existing) return existing;
      triggerRequest(id);
      if (signal?.aborted) return;
      // Only resolve() needs to retain a waiter. Polling get() during a
      // shared import creates no extra work on its eventual completion.
      const pending = [...(activators.get(id) ?? [])].flatMap(joinable);
      const parent = fallback.get(id);
      if (parent) pending.push(...joinable(parent));
      if (!pending.length) return registry.binding(token);

      const result = await new Promise<ServiceBinding<T> | undefined>((resolve) => {
        const group = waiting.get(id) ?? new Set<() => void>();
        waiting.set(id, group);
        const finish = (binding?: ServiceBinding<T>) => {
          if (!group.delete(cancel)) return;
          if (!group.size) waiting.delete(id);
          signal?.removeEventListener('abort', cancel);
          detach();
          resolve(binding);
        };
        const cancel = () => finish();
        const detach = join(pending, () => finish(registry.binding(token)));
        group.add(cancel);
        signal?.addEventListener('abort', cancel, { once: true });
      });
      return !signal?.aborted && result === registry.binding(token) ? result : undefined;
    },

    has<T>(token: ServiceToken<T>): boolean {
      return providers.has(token.id);
    },

    subscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void, requestOnRegistration?: boolean): () => void {
      let subs = listeners.get(token.id);
      if (!subs) {
        subs = new Set();
        listeners.set(token.id, subs);
      }
      const wrapped: Listener = { send: (value) => fn(value as T | undefined), requestOnRegistration: !!requestOnRegistration };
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
      const entry = activatorEntry(activator);
      set.add(entry);
      // A mounted consumer can outlive a disabled provider. Wait until
      // the provider has registered its cleanup before invoking it.
      const wanted = () => [...(listeners.get(token.id) ?? [])].some((sub) => sub.requestOnRegistration);
      if (wanted() && !providers.has(token.id))
        queueMicrotask(() => {
          if (entry.state.kind === 'new' && activators.get(token.id)?.has(entry) && wanted() && !providers.has(token.id))
            void triggerRequest(token.id);
        });
      return toDisposable(() => {
        const cur = activators.get(token.id);
        if (!cur) return;
        running(entry)?.finish('retired');
        cur.delete(entry);
        if (cur.size === 0) activators.delete(token.id);
      });
    },

    request<T>(token: ServiceToken<T>): void {
      triggerRequest(token.id);
    },

    setDefaultActivator(activator: ((serviceId: string) => void | Promise<void>) | undefined): void {
      defaultActivator = activator;
      clearFallback();
    },

    resources() {
      const tick = now();
      let oldestPendingMs = 0;
      for (const request of requests) oldestPendingMs = Math.max(oldestPendingMs, Math.round(tick - request.started));
      const subscriptions = [...listeners.values()].reduce((n, set) => n + set.size, 0);
      const hooks = [...activators.values()].reduce((n, set) => n + set.size, 0);
      return {
        providers: providers.size,
        subscriptions,
        hooks,
        pending: requests.size,
        waiting: [...waiting.values()].reduce((n, group) => n + group.size, 0),
        oldestPendingMs,
        ...exits,
      };
    },

    clear(): void {
      const ids = [...providers.keys()];
      for (const id of ids) withdraw(id);
      for (const id of ids) notify(id, undefined);
      listeners.clear();
      for (const entries of activators.values()) for (const entry of entries) running(entry)?.finish('retired');
      activators.clear();
      activeRequests.clear();
      clearFallback();
    },
  };

  return registry;
}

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
