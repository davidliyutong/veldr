// @state plugin-activation | Renderer and registration | suspend, unload or re-register | request a fresh activation | revoke and dispose owned resources only | Current plugin registration
import { useCallback, useSyncExternalStore } from 'react';
import { evidence } from '../../platform/diagnosticEvidence';
import { recordUiDiagnostic } from '../../platform/diagnosticsStore';
import { DisposableStore, type Disposable } from './disposable';
import { createPluginManifest, type ActivationEvent, type PluginManifest, type PluginManifestInput } from './manifest';
import { serviceRegistry, useService, type ServiceActivator, type ServiceRegistry, type ServiceToken } from './services';

/** Lifecycle states of a plugin managed by PluginHost. */
export type PluginLifecycleState = 'registered' | 'activating' | 'active' | 'suspended' | 'deactivated';

/** Sliding fault window (ms) for the error circuit breaker. */
export const FAULT_WINDOW_MS = 10_000;
/** Number of uncaught plugin errors within FAULT_WINDOW_MS that trips the
 * circuit breaker and automatically suspends the plugin. */
export const FAULT_THRESHOLD = 5;

/** Activation-scoped view of ServiceRegistry exposed on PluginContext. */
export interface ScopedServiceAccess extends Pick<ServiceRegistry, 'provide' | 'onServiceRequest' | 'get' | 'peek' | 'has'> {
  resolve<T>(token: ServiceToken<T>): Promise<T | undefined>;
  subscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): () => void;
  useService<T>(token: ServiceToken<T> | undefined): T | undefined;
}

/** Activation-scoped runtime context handed to a plugin's activate(ctx). */
export interface PluginContext {
  readonly id: string;
  readonly manifest: PluginManifest;
  readonly signal: AbortSignal;
  readonly disposables: DisposableStore;
  readonly services: ScopedServiceAccess;
  /** Registers a cleanup callback executed when the plugin deactivates or is
   * suspended by the circuit breaker. */
  onDeactivate(fn: () => void): Disposable;
}

/**
 * Follow an optional service without forcing its lazy activation. Replace its
 * resources as one unit. Either mount or cleanup may synchronously publish a
 * different provider, even one using the very same implementation object.
 */
export function bindService<T>(ctx: PluginContext, token: ServiceToken<T>, mount: (value: T, owned: DisposableStore) => void) {
  let binding: DisposableStore | undefined;
  const attach = (value: T | undefined) => {
    const previous = binding;
    const next = value === undefined ? undefined : new DisposableStore();
    binding = next;
    previous?.dispose();
    if (value === undefined || !next || binding !== next || ctx.signal.aborted) return;
    try {
      mount(value, next);
    } catch (error) {
      next.dispose();
      throw error;
    }
  };
  ctx.onDeactivate(() => attach(undefined));
  ctx.services.subscribe(token, attach);
  attach(ctx.services.peek(token));
}

export interface FaultTrackerOptions {
  windowMs?: number;
  threshold?: number;
  now?: () => number;
  onSuspend?: (pluginId: string, error: Error) => void;
}

interface FaultBucket {
  timestamps: number[];
  lastError?: Error;
  suspended: boolean;
}

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

const EMPTY_IDS: readonly string[] = Object.freeze([]);

/** Tracks per-plugin uncaught errors over a sliding window and trips the
 * circuit breaker when a plugin reaches FAULT_THRESHOLD errors within
 * FAULT_WINDOW_MS. */
export class PluginFaultTracker {
  readonly #windowMs: number;
  readonly #threshold: number;
  readonly #now: () => number;
  readonly #onSuspend?: (pluginId: string, error: Error) => void;
  readonly #buckets = new Map<string, FaultBucket>();
  readonly #listeners = new Set<() => void>();
  #suspendedSnapshot: readonly string[] = EMPTY_IDS;

  constructor(opts: FaultTrackerOptions = {}) {
    this.#windowMs = opts.windowMs ?? FAULT_WINDOW_MS;
    this.#threshold = opts.threshold ?? FAULT_THRESHOLD;
    this.#now = opts.now ?? (() => Date.now());
    this.#onSuspend = opts.onSuspend;
  }

  #rebuildSnapshot() {
    const ids: string[] = [];
    for (const [id, b] of this.#buckets) {
      if (b.suspended) ids.push(id);
    }
    this.#suspendedSnapshot = ids.length ? Object.freeze(ids) : EMPTY_IDS;
  }

  #notify() {
    for (const fn of [...this.#listeners]) {
      try {
        fn();
      } catch (err) {
        console.warn('PluginFaultTracker: listener threw', err);
      }
    }
  }

  #bucket(pluginId: string) {
    let bucket = this.#buckets.get(pluginId);
    if (!bucket) {
      bucket = { timestamps: [], suspended: false };
      this.#buckets.set(pluginId, bucket);
    }
    return bucket;
  }

  #prune(bucket: FaultBucket, now: number) {
    const cutoff = now - this.#windowMs;
    if (bucket.timestamps.length && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    }
  }

  /** Records an uncaught error for pluginId. Returns true when pluginId is now
   * suspended by the circuit breaker. */
  recordError(pluginId: string, error: unknown, op?: string): boolean {
    const err = toError(error);
    const now = this.#now();
    const bucket = this.#bucket(pluginId);
    bucket.lastError = err;
    recordUiDiagnostic({
      channel: 'ui:plugins',
      level: 'error',
      pluginId,
      code: op || 'plugin_error',
      message: `${pluginId}${op ? ` (${op})` : ''}: ${err.message || err.name || 'Error'}`,
      ...(err.stack ? { detail: err.stack } : {}),
    });
    if (bucket.suspended) return true;
    this.#prune(bucket, now);
    bucket.timestamps.push(now);
    if (bucket.timestamps.length >= this.#threshold) {
      bucket.suspended = true;
      this.#rebuildSnapshot();
      try {
        this.#onSuspend?.(pluginId, err);
      } catch (suspendErr) {
        console.warn(`PluginFaultTracker: onSuspend(${pluginId}) threw`, suspendErr);
      }
      this.#notify();
      return true;
    }
    return false;
  }

  /** Explicitly marks a plugin suspended outside threshold counting. */
  markSuspended(pluginId: string, error?: unknown): void {
    const bucket = this.#bucket(pluginId);
    if (error !== undefined) bucket.lastError = toError(error);
    if (bucket.suspended) return;
    bucket.suspended = true;
    this.#rebuildSnapshot();
    this.#notify();
  }

  isSuspended(pluginId: string): boolean {
    return this.#buckets.get(pluginId)?.suspended === true;
  }

  /** Stable immutable array snapshot of currently suspended plugin ids
   * (referentially unchanged until the suspended set changes). */
  suspendedIds(): readonly string[] {
    return this.#suspendedSnapshot;
  }

  lastError(pluginId: string): Error | undefined {
    return this.#buckets.get(pluginId)?.lastError;
  }

  /** Clears fault history and lifts suspension for pluginId. */
  resume(pluginId: string): boolean {
    const bucket = this.#buckets.get(pluginId);
    if (!bucket) return false;
    const wasSuspended = bucket.suspended;
    this.#buckets.delete(pluginId);
    if (wasSuspended) {
      this.#rebuildSnapshot();
      this.#notify();
    }
    return wasSuspended;
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  reset(): void {
    const hadSuspended = this.#suspendedSnapshot.length > 0;
    this.#buckets.clear();
    this.#suspendedSnapshot = EMPTY_IDS;
    if (hadSuspended) this.#notify();
  }
}

export interface ManagedPluginModule {
  id?: string;
  /** Publish lazy contributions once, after activation installed its subscriptions. */
  ready?(signal: AbortSignal): void;
  activationEvents?: readonly ActivationEvent[];
  activate?(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void;
}

export interface ManagedPluginSpec extends PluginManifestInput {
  discardPending?(): void;
  load?: () => Promise<ManagedPluginModule | undefined>;
  activate?(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void;
}

type Stopped = { kind: 'suspended' } | { kind: 'deactivated'; failure?: { lifetime: symbol; error: Error } };
type Resources = { ac: AbortController; disposables: DisposableStore };
type Lifecycle =
  | { kind: 'registered' }
  | Stopped
  | { kind: 'retiring'; target: Stopped }
  | { kind: 'activating'; resources: Resources; task: Promise<boolean>; startedAt: number; cancel: (target: Stopped['kind']) => void }
  | { kind: 'active'; resources: Resources };

type LifecycleEvent =
  | Extract<Lifecycle, { kind: 'activating' | 'retiring' }>
  | { kind: 'activated'; resources: Resources }
  | { kind: 'disposed' | 'resume' | 'invalidate' };

function transition(life: Lifecycle, event: LifecycleEvent): Lifecycle {
  switch (event.kind) {
    case 'activating':
      return life.kind === 'registered' || life.kind === 'deactivated' ? event : life;
    case 'activated':
      return life.kind === 'activating' && life.resources === event.resources ? { kind: 'active', resources: life.resources } : life;
    case 'retiring':
      return life.kind === 'retiring' ? life : event;
    case 'disposed':
      return life.kind === 'retiring' ? life.target : life;
    case 'invalidate':
      return life.kind === 'deactivated' ? { kind: 'deactivated' } : life;
    case 'resume':
      return life.kind === 'suspended' ? { kind: 'registered' } : life;
  }
}

function publicState(life: Lifecycle): PluginLifecycleState {
  return life.kind === 'retiring' ? life.target.kind : life.kind;
}

interface HostEntry {
  id: string;
  // Captured by delayed callbacks. A definition object can be reused across
  // registrations, or remain installed while switched off and back on.
  lifetime: symbol;
  manifest: PluginManifest;
  life: Lifecycle;
  // Cleared on successful import. Deactivation leaves the module cached.
  load?: ManagedPluginSpec['load'];
  ready?: ManagedPluginModule['ready'];
  discardPending?: ManagedPluginSpec['discardPending'];
  activate?: (ctx: PluginContext) => void | Promise<void>;
  deactivate?: () => void;
}

export interface PluginHostOptions {
  services?: ServiceRegistry;
  windowMs?: number;
  threshold?: number;
  now?: () => number;
  isEnabled?: (pluginId: string) => boolean;
}

const NOOP_DISPOSABLE: Disposable = Object.freeze({ dispose() {} });

/** Manages plugin registration, declarative activation events, activation-scoped
 * PluginContext creation, error circuit-breaking suspension, and clean
 * deactivation/resume. */
export class PluginHost {
  readonly services: ServiceRegistry;
  readonly #now: () => number;
  readonly faults: PluginFaultTracker;
  readonly #entries = new Map<string, HostEntry>();
  #startupFinished = false;
  #resetting = false;
  readonly #startupListeners = new Set<() => void>();
  readonly #stateListeners = new Set<() => void>();
  #isEnabled: (pluginId: string) => boolean;

  constructor(opts: PluginHostOptions = {}) {
    this.#now = opts.now ?? (() => performance.now());
    this.services = opts.services ?? serviceRegistry;
    this.#isEnabled = opts.isEnabled ?? (() => true);
    this.faults = new PluginFaultTracker({
      windowMs: opts.windowMs,
      threshold: opts.threshold,
      now: opts.now,
      onSuspend: (pluginId) => {
        this.#teardownEntry(pluginId, { kind: 'suspended' });
      },
    });
    this.services.setDefaultActivator((serviceId) => this.activateByEvent(`onService:${serviceId}`));
  }

  /** Configures a predicate telling the host whether a plugin is enabled by
   * user settings (wired by registry.ts). */
  setEnabledCheck(fn: (pluginId: string) => boolean): void {
    this.#isEnabled = fn;
  }

  #notifyState() {
    for (const fn of [...this.#stateListeners]) {
      try {
        fn();
      } catch (err) {
        console.warn('PluginHost: state listener threw', err);
      }
    }
  }

  #createContext(entry: HostEntry, ac: AbortController, disposables: DisposableStore): PluginContext {
    const reg = this.services;
    const live = () => 'resources' in entry.life && entry.life.resources.ac === ac && !ac.signal.aborted && !disposables.isDisposed;
    const mayProvide = (token: ServiceToken<unknown>) => {
      if (!live()) return false;
      if (token.pluginId !== entry.id) throw Error('plugin ' + entry.id + ' cannot provide ' + token.id + ' owned by ' + token.pluginId);
      return true;
    };
    const services: ScopedServiceAccess = {
      provide: <T>(token: ServiceToken<T>, impl: T): Disposable => {
        if (!mayProvide(token)) return NOOP_DISPOSABLE;
        const registration = reg.provide(token, impl);
        return disposables.addFn(() => registration.dispose());
      },
      get: <T>(token: ServiceToken<T>): T | undefined => {
        const value = live() ? reg.get(token) : undefined;
        return live() ? value : undefined;
      },
      peek: (token) => (live() ? reg.peek(token) : undefined),
      resolve: <T>(token: ServiceToken<T>): Promise<T | undefined> => {
        if (!live()) return Promise.resolve(undefined);
        // Cancel this consumer's wait without cancelling another plugin's
        // shared activation. A replacement provider may publish meanwhile.
        return new Promise<T | undefined>((resolve, reject) => {
          const pending = disposables.addFn(() => resolve(undefined));
          void reg.resolveBinding(token, ac.signal).then(
            (binding) => {
              if (disposables.delete(pending)) resolve(live() && binding === reg.binding(token) ? binding?.impl : undefined);
            },
            (error) => {
              if (disposables.delete(pending)) reject(error);
            },
          );
        });
      },
      has: (token) => live() && reg.has(token),
      subscribe: <T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): (() => void) => {
        if (ac.signal.aborted || disposables.isDisposed) return () => {};
        const d = disposables.addFn(
          reg.subscribe(token, (value) => {
            if (live()) fn(value);
          }),
        );
        return () => d.dispose();
      },
      onServiceRequest: <T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable => {
        if (!mayProvide(token)) return NOOP_DISPOSABLE;
        const registration = reg.onServiceRequest(token, () => (live() ? activator() : undefined));
        return disposables.addFn(() => registration.dispose());
      },
      useService: (token) => useService(token, reg, ac.signal),
    };
    return {
      id: entry.id,
      manifest: entry.manifest,
      signal: ac.signal,
      disposables,
      services,
      onDeactivate: (fn: () => void): Disposable => disposables.addFn(fn),
    };
  }

  #teardownEntry(pluginId: string, target: Stopped): void {
    const nextState = target.kind;
    const entry = this.#entries.get(pluginId);
    if (!entry || entry.life.kind === 'retiring') return;
    const prior = entry.life;
    // Invalidate before any cancellation or disposal callback can re-enter.
    entry.lifetime = Symbol();
    entry.life = transition(prior, { kind: 'retiring', target });
    try {
      const deactivateFn = entry.deactivate;
      if (prior.kind === 'activating') prior.cancel(nextState);
      try {
        entry.discardPending?.();
      } catch (err) {
        console.warn(`plugin ${pluginId}: pending cleanup failed`, err);
      }
      if ('resources' in prior) {
        const { ac, disposables } = prior.resources;
        if (!ac.signal.aborted) {
          try {
            ac.abort();
          } catch (err) {
            console.warn(`plugin ${pluginId}: abort failed`, err);
          }
        }
        if (deactivateFn) {
          try {
            deactivateFn();
          } catch (err) {
            console.warn(`plugin ${pluginId}: deactivate threw`, err);
          }
        }
        disposables.dispose();
      }
      if (prior.kind !== nextState) this.#notifyState();
    } finally {
      entry.life = transition(entry.life, { kind: 'disposed' });
    }
  }

  /** Registers (or replaces) a plugin entry in the host. Preserves suspension
   * status if the plugin is already suspended. */
  register(spec: ManagedPluginSpec): void {
    if (this.#resetting) return;
    const manifest = createPluginManifest(spec);
    const existing = this.#entries.get(spec.id);
    if (existing) {
      if ('resources' in existing.life) {
        this.#teardownEntry(spec.id, { kind: 'deactivated' });
        if (this.#entries.get(spec.id) !== existing) return;
      }
    }
    // Each registration owns its own activation even when the id is reused.
    const entry: HostEntry = {
      id: spec.id,
      lifetime: Symbol(),
      manifest,
      life: { kind: this.faults.isSuspended(spec.id) ? 'suspended' : 'registered' },
      load: spec.load,
      discardPending: spec.discardPending,
      activate: spec.activate,
      deactivate: spec.deactivate,
    };
    this.#entries.set(spec.id, entry);
    this.#notifyState();
  }

  /** Updates a lazy entry once its full module has been loaded. */
  #applyLoadedModule(entry: HostEntry, mod: ManagedPluginModule): void {
    if (mod.id !== undefined && mod.id !== entry.id) throw new Error('plugin manifest id mismatch');
    if (mod.activationEvents?.length) entry.manifest = createPluginManifest({ id: entry.id, activationEvents: mod.activationEvents });
    entry.ready = mod.ready;
    entry.activate = mod.activate;
    entry.deactivate = mod.deactivate;
  }

  unregister(pluginId: string): void {
    const entry = this.#entries.get(pluginId);
    if (!entry) return;
    this.#teardownEntry(pluginId, { kind: 'deactivated' });
    if (this.#entries.get(pluginId) !== entry) return;
    this.#entries.delete(pluginId);
    this.#notifyState();
  }

  /** An opaque identity for callbacks retained by menus or other owners. */
  lifetime(pluginId: string): symbol | undefined {
    const entry = this.#entries.get(pluginId);
    return this.#resetting || entry?.life.kind === 'retiring' ? undefined : entry?.lifetime;
  }

  // Fault history outlives retries, cancellations and same-id replacements.
  // Only the failed activation may report its error to a waiting caller.
  activationError(pluginId: string, lifetime: symbol): Error | undefined {
    const life = this.#entries.get(pluginId)?.life;
    return life?.kind === 'deactivated' && life.failure?.lifetime === lifetime ? life.failure.error : undefined;
  }

  getState(pluginId: string): PluginLifecycleState | undefined {
    if (this.faults.isSuspended(pluginId)) return 'suspended';
    const entry = this.#entries.get(pluginId);
    return entry && publicState(entry.life);
  }

  /** Anonymous, point-in-time totals. No manifest ids or callback data
   * cross the diagnostic boundary. */
  resources() {
    const now = this.#now();
    const snapshot = { active: 0, activating: 0, suspended: 0, disposables: 0, oldestActivationMs: 0 };
    for (const entry of this.#entries.values()) {
      const { life } = entry;
      const state = publicState(life);
      if (state === 'active' || state === 'activating' || state === 'suspended') snapshot[state]++;
      if (life.kind === 'activating') snapshot.oldestActivationMs = Math.max(snapshot.oldestActivationMs, Math.round(now - life.startedAt));
      if ('resources' in life) snapshot.disposables += life.resources.disposables.size;
    }
    return snapshot;
  }

  getManifest(pluginId: string): PluginManifest | undefined {
    return this.#entries.get(pluginId)?.manifest;
  }

  /** Activates pluginId (loading its lazy module first if needed) and runs its
   * activate(ctx) lifecycle hook. Returns true when active. */
  async activate(pluginId: string): Promise<boolean> {
    const entry = this.#entries.get(pluginId);
    if (!entry || entry.life.kind === 'retiring' || this.#resetting) return false;
    if (this.faults.isSuspended(pluginId) || entry.life.kind === 'suspended') return false;
    if (!this.#isEnabled(pluginId)) return false;
    if (entry.life.kind === 'active') return true;
    if (entry.life.kind === 'activating') return entry.life.task;

    const trace = evidence.begin('plugin-activation', entry);
    const resources: Resources = { ac: new AbortController(), disposables: new DisposableStore(4096) };
    const { ac, disposables } = resources;
    const current = () => this.#entries.get(pluginId) === entry && 'resources' in entry.life && entry.life.resources === resources;
    const continueActivation = () => {
      if (!current()) return false;
      const suspended = this.faults.isSuspended(pluginId);
      if (!suspended && this.#isEnabled(pluginId)) return current();
      if (current()) this.#teardownEntry(pluginId, { kind: suspended ? 'suspended' : 'deactivated' });
      return false;
    };
    // A state listener, loader or synchronous activate hook can request this
    // same plugin before the first await. Publish the shared task first.
    let settle!: (active: boolean) => void;
    const task = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    let failed = false;
    const cancel = (reason: Stopped['kind']) => {
      if (!failed) trace('invalidated', undefined, undefined, reason);
      settle(false);
    };
    entry.life = transition(entry.life, { kind: 'activating', resources, task, cancel, startedAt: this.#now() });
    this.#notifyState();

    const run = async (): Promise<boolean> => {
      try {
        if (!continueActivation()) return false;
        if (entry.load) {
          trace.stage('load');
          const mod = await entry.load();
          if (!continueActivation()) return false;
          if (mod) this.#applyLoadedModule(entry, mod);
          entry.load = undefined;
        }
        trace.stage('activate');
        if (entry.activate) {
          await entry.activate(this.#createContext(entry, ac, disposables));
          if (!continueActivation()) return false;
        }
        entry.life = transition(entry.life, { kind: 'activated', resources });
        trace.stage('ready');
        entry.ready?.(ac.signal);
        if (!current()) return false;
        entry.ready = undefined;
        this.#notifyState();
        return current();
      } catch (err) {
        if (!current()) return false;
        console.warn(`plugin ${pluginId}: activate failed`, err);
        // Fault handling can synchronously retire the entry. That cleanup
        // must not turn a loader exception into a late activation replay.
        failed = true;
        trace('failed', undefined, undefined, 'exception');
        const error = toError(err);
        const tripped = this.faults.recordError(pluginId, error, 'activate');
        if (current()) {
          this.#teardownEntry(
            pluginId,
            tripped || this.faults.isSuspended(pluginId)
              ? { kind: 'suspended' }
              : { kind: 'deactivated', failure: { lifetime: entry.lifetime, error } },
          );
        }
        return false;
      }
    };
    void run().then(
      (active) => {
        if (!failed) trace(active ? 'committed' : current() ? 'failed' : 'discarded');
        settle(active);
      },
      () => {
        if (!failed) trace('failed', undefined, undefined, 'exception');
        settle(false);
      },
    );
    return task;
  }

  get startupFinished(): boolean {
    return this.#startupFinished;
  }

  onStartupFinished(fn: () => void): () => void {
    if (this.#startupFinished) {
      fn();
      return () => {};
    }
    this.#startupListeners.add(fn);
    return () => {
      this.#startupListeners.delete(fn);
    };
  }

  /** Activates every enabled, non-suspended plugin declaring `event` in its
   * manifest's activationEvents. */
  async activateByEvent(event: ActivationEvent): Promise<void> {
    if (event === 'onStartupFinished') {
      this.#startupFinished = true;
      for (const fn of [...this.#startupListeners]) {
        if (!this.#startupListeners.delete(fn)) continue;
        try {
          fn();
        } catch (err) {
          console.warn('plugin startup listener threw', err);
        }
      }
    }
    const targets: { id: string; lifetime: symbol }[] = [];
    for (const entry of this.#entries.values()) {
      if (this.faults.isSuspended(entry.id) || entry.life.kind === 'suspended') continue;
      if (!this.#isEnabled(entry.id)) continue;
      if (entry.manifest.activationEvents.includes(event)) targets.push({ id: entry.id, lifetime: entry.lifetime });
    }
    if (targets.length === 0) return;
    // One activation may synchronously replace or disable a later target.
    await Promise.all(targets.map(({ id, lifetime }) => this.lifetime(id) === lifetime && this.activate(id)));
  }

  /** Cleanly deactivates pluginId, aborting its signal and disposing all its
   * registered disposables and services. */
  deactivate(pluginId: string): void {
    const entry = this.#entries.get(pluginId);
    if (!entry) return;
    if (entry.life.kind === 'suspended') return;
    // Plugins without lifecycle hooks can supply commands again after
    // re-enabling, even though no activation changed their host state.
    if (entry.life.kind === 'deactivated') {
      entry.life = transition(entry.life, { kind: 'invalidate' });
      entry.lifetime = Symbol();
      return;
    }
    this.#teardownEntry(pluginId, { kind: 'deactivated' });
  }

  /** Immediately suspends pluginId, tearing down its context and marking it
   * suspended in the fault tracker. */
  suspend(pluginId: string, error?: unknown): void {
    this.#teardownEntry(pluginId, { kind: 'suspended' });
    this.faults.markSuspended(pluginId, error);
  }

  /** Clears fault history, lifts suspension synchronously, and re-activates
   * pluginId cleanly if registered and enabled. */
  resume(pluginId: string): Promise<boolean> {
    this.faults.resume(pluginId);
    const entry = this.#entries.get(pluginId);
    if (!entry) return Promise.resolve(false);
    if (entry.life.kind === 'suspended') {
      entry.life = transition(entry.life, { kind: 'resume' });
      this.#notifyState();
    }
    if (!this.#isEnabled(pluginId)) return Promise.resolve(false);
    return this.activate(pluginId);
  }

  /** Executes a synchronous plugin callback inside an error guard, returning
   * fallback when suspended or when fn throws (recording the fault). */
  safeInvoke<T>(pluginId: string, op: string, fn: () => T): T | undefined;
  safeInvoke<T>(pluginId: string, op: string, fn: () => T, fallback: T): T;
  safeInvoke<T>(pluginId: string, op: string, fn: () => T, fallback?: T): T | undefined {
    if (this.faults.isSuspended(pluginId)) return fallback;
    const lifetime = this.lifetime(pluginId);
    try {
      return fn();
    } catch (err) {
      console.warn(`plugin ${pluginId}: ${op}`, err);
      if (this.lifetime(pluginId) === lifetime) this.faults.recordError(pluginId, err, op);
      return fallback;
    }
  }

  subscribeState(fn: () => void): () => void {
    this.#stateListeners.add(fn);
    return () => {
      this.#stateListeners.delete(fn);
    };
  }

  /** Resets all managed plugins and fault state (primarily for tests). */
  reset(): void {
    if (this.#resetting) return;
    this.#resetting = true;
    try {
      this.#startupFinished = false;
      this.#startupListeners.clear();
      for (const id of [...this.#entries.keys()]) {
        this.#teardownEntry(id, { kind: 'deactivated' });
      }
      this.#entries.clear();
      this.faults.reset();
      this.#notifyState();
    } finally {
      this.#resetting = false;
    }
  }
}

/** Creates an isolated PluginHost for tests. */
export function createPluginHost(opts: PluginHostOptions = {}): PluginHost {
  return new PluginHost(opts);
}

/** Global PluginHost singleton wired to the global serviceRegistry. */
export const pluginHost: PluginHost = new PluginHost({ services: serviceRegistry });

/** Records an uncaught error for pluginId into the global circuit breaker.
 * Returns true if pluginId is now suspended. */
export function recordPluginError(pluginId: string, error: unknown, op?: string): boolean {
  return pluginHost.faults.recordError(pluginId, error, op);
}

/** Whether pluginId is currently suspended by the error circuit breaker. */
export function isPluginSuspended(pluginId: string): boolean {
  return pluginHost.faults.isSuspended(pluginId);
}

/** Immutable list of currently suspended plugin ids. */
export function suspendedPlugins(): readonly string[] {
  return pluginHost.faults.suspendedIds();
}

/** The most recent error recorded for pluginId, if any. */
export function getPluginLastError(pluginId: string): Error | undefined {
  return pluginHost.faults.lastError(pluginId);
}

/** Clears fault history and re-enables/re-activates pluginId cleanly. */
export function resumePlugin(pluginId: string): Promise<boolean> {
  return pluginHost.resume(pluginId);
}

/** Subscribes to changes in the set of suspended plugins. */
export function subscribeSuspendedPlugins(fn: () => void): () => void {
  return pluginHost.faults.subscribe(fn);
}

/** React hook returning the immutable array of currently suspended plugin ids. */
export function useSuspendedPlugins(host: PluginHost = pluginHost): readonly string[] {
  const subscribe = useCallback((onChange: () => void) => host.faults.subscribe(onChange), [host]);
  const getSnapshot = useCallback(() => host.faults.suspendedIds(), [host]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** React hook returning whether a specific pluginId is currently suspended. */
export function usePluginSuspended(pluginId: string | undefined, host: PluginHost = pluginHost): boolean {
  const subscribe = useCallback((onChange: () => void) => host.faults.subscribe(onChange), [host]);
  const getSnapshot = useCallback(() => (pluginId ? host.faults.isSuspended(pluginId) : false), [host, pluginId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Invokes a plugin callback synchronously with error isolation and circuit
 * breaker fault tracking; suppresses calls while pluginId is suspended. */
export function safeInvoke<T>(pluginId: string, op: string, fn: () => T): T | undefined;
export function safeInvoke<T>(pluginId: string, op: string, fn: () => T, fallback: T): T;
export function safeInvoke<T>(pluginId: string, op: string, fn: () => T, fallback?: T): T | undefined {
  return pluginHost.safeInvoke(pluginId, op, fn, fallback as T);
}

/** Fires a declarative activation event across all registered plugins. */
export function activateByEvent(event: ActivationEvent): Promise<void> {
  return pluginHost.activateByEvent(event);
}

/** Resets the global PluginHost (deactivating active plugins and clearing fault
 * state). Intended for test cleanup. */
export function resetPluginHost(): void {
  pluginHost.reset();
}

if (import.meta.env.MODE === 'test') globalThis.registerRendererReset('host', resetPluginHost);
