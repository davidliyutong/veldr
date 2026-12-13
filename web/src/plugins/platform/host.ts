// Tier-1 Plugin Host, capability-scoped PluginContext (VeldrPluginAPI),
// lifecycle state machine, and sliding-window Error Circuit Breaker.
import { useCallback, useSyncExternalStore } from 'react';
import { recordUiDiagnostic } from '../../diagnosticsStore';
import { DisposableStore, toDisposable, type Disposable } from './disposable';
import {
  createPluginManifest,
  hasCapability,
  type ActivationEvent,
  type PluginCapability,
  type PluginManifest,
  type PluginManifestInput,
} from './manifest';
import { serviceRegistry, useService, type ServiceActivator, type ServiceRegistry, type ServiceToken } from './services';

/** Lifecycle states of a plugin managed by PluginHost. */
export type PluginLifecycleState = 'registered' | 'activating' | 'active' | 'suspended' | 'deactivated';

/** Sliding fault window (ms) for the error circuit breaker. */
export const FAULT_WINDOW_MS = 10_000;
/** Number of uncaught plugin errors within FAULT_WINDOW_MS that trips the
 * circuit breaker and automatically suspends the plugin. */
export const FAULT_THRESHOLD = 5;

/** Thrown when a plugin invokes a host capability absent from its manifest. */
export class PluginCapabilityError extends Error {
  constructor(
    readonly pluginId: string,
    readonly capability: PluginCapability,
  ) {
    super(`plugin ${pluginId}: missing capability "${capability}"`);
    this.name = 'PluginCapabilityError';
  }
}

/** Capability-scoped view of ServiceRegistry exposed on PluginContext. */
export interface ScopedServiceAccess {
  provide<T>(token: ServiceToken<T>, impl: T): Disposable;
  get<T>(token: ServiceToken<T>): T | undefined;
  peek<T>(token: ServiceToken<T>): T | undefined;
  resolve<T>(token: ServiceToken<T>): Promise<T | undefined>;
  has<T>(token: ServiceToken<T>): boolean;
  subscribe<T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): () => void;
  onServiceRequest<T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable;
  useService<T>(token: ServiceToken<T>): T | undefined;
}

/** Capability-scoped runtime context handed to a plugin's activate(ctx). */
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

/** Alias preserving the platform API name for plugin authors. */
export type VeldrPluginAPI = PluginContext;

export interface FaultTrackerOptions {
  windowMs?: number;
  threshold?: number;
  now?: () => number;
  onSuspend?: (pluginId: string, error: Error) => void;
}

export interface FaultRecord {
  readonly at: number;
  readonly op?: string;
  readonly message: string;
  readonly stack?: string;
}

const MAX_PLUGIN_FAULTS = 20;

interface FaultBucket {
  timestamps: number[];
  lastError?: Error;
  lastOp?: string;
  faults: FaultRecord[];
  suspended: boolean;
  suspendedAt?: number;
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
    let bucket = this.#buckets.get(pluginId);
    if (!bucket) {
      bucket = { timestamps: [], faults: [], suspended: false };
      this.#buckets.set(pluginId, bucket);
    }
    bucket.lastError = err;
    bucket.lastOp = op;
    bucket.faults.push({
      at: now,
      ...(op ? { op } : {}),
      message: err.message || err.name || 'Error',
      ...(err.stack ? { stack: err.stack } : {}),
    });
    if (bucket.faults.length > MAX_PLUGIN_FAULTS) {
      bucket.faults.splice(0, bucket.faults.length - MAX_PLUGIN_FAULTS);
    }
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
      bucket.suspendedAt = now;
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
    let bucket = this.#buckets.get(pluginId);
    if (!bucket) {
      bucket = { timestamps: [], faults: [], suspended: false };
      this.#buckets.set(pluginId, bucket);
    }
    if (error !== undefined) bucket.lastError = toError(error);
    if (bucket.suspended) return;
    bucket.suspended = true;
    bucket.suspendedAt = this.#now();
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

  errorCount(pluginId: string): number {
    const bucket = this.#buckets.get(pluginId);
    if (!bucket) return 0;
    this.#prune(bucket, this.#now());
    return bucket.timestamps.length;
  }

  lastError(pluginId: string): Error | undefined {
    return this.#buckets.get(pluginId)?.lastError;
  }

  lastOp(pluginId: string): string | undefined {
    return this.#buckets.get(pluginId)?.lastOp;
  }

  faultHistory(pluginId: string): readonly FaultRecord[] {
    return this.#buckets.get(pluginId)?.faults ?? [];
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
  manifest?: PluginManifest;
  activationEvents?: readonly ActivationEvent[];
  capabilities?: readonly PluginCapability[];
  trustTier?: PluginManifest['trustTier'];
  activate?(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void;
}

export interface ManagedPluginSpec extends PluginManifestInput {
  load?: () => Promise<ManagedPluginModule | undefined>;
  activate?(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void;
}

interface HostEntry {
  id: string;
  manifest: PluginManifest;
  state: PluginLifecycleState;
  load?: () => Promise<ManagedPluginModule | undefined>;
  loaded: boolean;
  activate?: (ctx: PluginContext) => void | Promise<void>;
  deactivate?: () => void;
  ac?: AbortController;
  disposables?: DisposableStore;
  activating?: Promise<boolean>;
}

export interface PluginHostOptions {
  services?: ServiceRegistry;
  windowMs?: number;
  threshold?: number;
  now?: () => number;
  isEnabled?: (pluginId: string) => boolean;
}

const NOOP_DISPOSABLE: Disposable = Object.freeze({ dispose() {} });

/** Manages plugin registration, declarative activation events, capability-scoped
 * PluginContext creation, error circuit-breaking suspension, and clean
 * deactivation/resume. */
export class PluginHost {
  readonly services: ServiceRegistry;
  readonly faults: PluginFaultTracker;
  readonly #entries = new Map<string, HostEntry>();
  readonly #stateListeners = new Set<() => void>();
  #isEnabled: (pluginId: string) => boolean;

  constructor(opts: PluginHostOptions = {}) {
    this.services = opts.services ?? serviceRegistry;
    this.#isEnabled = opts.isEnabled ?? (() => true);
    this.faults = new PluginFaultTracker({
      windowMs: opts.windowMs,
      threshold: opts.threshold,
      now: opts.now,
      onSuspend: (pluginId) => {
        this.#teardownEntry(pluginId, 'suspended');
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

  #requireCap(manifest: PluginManifest, cap: PluginCapability): void {
    if (!hasCapability(manifest, cap)) {
      throw new PluginCapabilityError(manifest.id, cap);
    }
  }

  #createContext(entry: HostEntry, ac: AbortController, disposables: DisposableStore): PluginContext {
    const manifest = entry.manifest;
    const reg = this.services;
    const services: ScopedServiceAccess = {
      provide: <T>(token: ServiceToken<T>, impl: T): Disposable => {
        this.#requireCap(manifest, 'services:provide');
        if (ac.signal.aborted || disposables.isDisposed) return NOOP_DISPOSABLE;
        return disposables.add(reg.provide(token, impl));
      },
      get: <T>(token: ServiceToken<T>): T | undefined => {
        this.#requireCap(manifest, 'services:consume');
        return reg.get(token);
      },
      peek: <T>(token: ServiceToken<T>): T | undefined => {
        this.#requireCap(manifest, 'services:consume');
        return reg.peek(token);
      },
      resolve: <T>(token: ServiceToken<T>): Promise<T | undefined> => {
        this.#requireCap(manifest, 'services:consume');
        return reg.resolve(token);
      },
      has: <T>(token: ServiceToken<T>): boolean => {
        this.#requireCap(manifest, 'services:consume');
        return reg.has(token);
      },
      subscribe: <T>(token: ServiceToken<T>, fn: (impl: T | undefined) => void): (() => void) => {
        this.#requireCap(manifest, 'services:consume');
        if (ac.signal.aborted || disposables.isDisposed) return () => {};
        const off = reg.subscribe(token, fn);
        const d = disposables.add(toDisposable(off));
        return () => d.dispose();
      },
      onServiceRequest: <T>(token: ServiceToken<T>, activator: ServiceActivator): Disposable => {
        this.#requireCap(manifest, 'services:provide');
        if (ac.signal.aborted || disposables.isDisposed) return NOOP_DISPOSABLE;
        return disposables.add(reg.onServiceRequest(token, activator));
      },
      useService: <T>(token: ServiceToken<T>): T | undefined => {
        this.#requireCap(manifest, 'services:consume');
        return useService(token, reg);
      },
    };
    return {
      id: entry.id,
      manifest,
      signal: ac.signal,
      disposables,
      services,
      onDeactivate: (fn: () => void): Disposable => disposables.add(toDisposable(fn)),
    };
  }

  #teardownEntry(pluginId: string, nextState: 'suspended' | 'deactivated'): void {
    const entry = this.#entries.get(pluginId);
    if (!entry) return;
    const prevState = entry.state;
    const ac = entry.ac;
    const disposables = entry.disposables;
    const deactivateFn = entry.deactivate;
    entry.ac = undefined;
    entry.disposables = undefined;
    entry.activating = undefined;
    entry.state = nextState;

    if (ac && !ac.signal.aborted) {
      try {
        ac.abort();
      } catch (err) {
        console.warn(`plugin ${pluginId}: abort failed`, err);
      }
    }
    if (deactivateFn && (prevState === 'active' || prevState === 'activating')) {
      try {
        deactivateFn();
      } catch (err) {
        console.warn(`plugin ${pluginId}: deactivate threw`, err);
      }
    }
    if (disposables && !disposables.isDisposed) {
      disposables.dispose();
    }
    if (prevState !== nextState) this.#notifyState();
  }

  /** Registers (or replaces) a plugin entry in the host. Preserves suspension
   * status if the plugin is already suspended. */
  register(spec: ManagedPluginSpec): void {
    const manifest = createPluginManifest(spec);
    const existing = this.#entries.get(spec.id);
    if (existing) {
      if (existing.state === 'active' || existing.state === 'activating') {
        this.#teardownEntry(spec.id, 'deactivated');
      }
      existing.manifest = manifest;
      existing.load = spec.load;
      existing.loaded = !spec.load;
      existing.activate = spec.activate;
      existing.deactivate = spec.deactivate;
      existing.state = this.faults.isSuspended(spec.id) ? 'suspended' : 'registered';
      this.#notifyState();
      return;
    }
    const entry: HostEntry = {
      id: spec.id,
      manifest,
      state: this.faults.isSuspended(spec.id) ? 'suspended' : 'registered',
      load: spec.load,
      loaded: !spec.load,
      activate: spec.activate,
      deactivate: spec.deactivate,
    };
    this.#entries.set(spec.id, entry);
    this.#notifyState();
  }

  /** Updates a lazy entry once its full module has been loaded. */
  applyLoadedModule(pluginId: string, mod: ManagedPluginModule): void {
    const entry = this.#entries.get(pluginId);
    if (!entry) return;
    entry.loaded = true;
    const mergedEvents =
      mod.manifest?.activationEvents ?? (mod.activationEvents?.length ? mod.activationEvents : entry.manifest.activationEvents);
    const mergedCaps = mod.manifest?.capabilities ?? mod.capabilities ?? entry.manifest.capabilities;
    const mergedTier = mod.manifest?.trustTier ?? mod.trustTier ?? entry.manifest.trustTier;
    entry.manifest = createPluginManifest({
      id: pluginId,
      trustTier: mergedTier,
      activationEvents: mergedEvents,
      capabilities: mergedCaps,
    });
    entry.activate = mod.activate;
    entry.deactivate = mod.deactivate;
  }

  unregister(pluginId: string): void {
    if (!this.#entries.has(pluginId)) return;
    this.#teardownEntry(pluginId, 'deactivated');
    this.#entries.delete(pluginId);
    this.#notifyState();
  }

  getState(pluginId: string): PluginLifecycleState | undefined {
    if (this.faults.isSuspended(pluginId)) return 'suspended';
    return this.#entries.get(pluginId)?.state;
  }

  getManifest(pluginId: string): PluginManifest | undefined {
    return this.#entries.get(pluginId)?.manifest;
  }

  /** Activates pluginId (loading its lazy module first if needed) and runs its
   * activate(ctx) lifecycle hook. Returns true when active. */
  async activate(pluginId: string): Promise<boolean> {
    const entry = this.#entries.get(pluginId);
    if (!entry) return false;
    if (this.faults.isSuspended(pluginId) || entry.state === 'suspended') return false;
    if (!this.#isEnabled(pluginId)) return false;
    if (entry.state === 'active') return true;
    if (entry.activating) return entry.activating;

    entry.state = 'activating';
    this.#notifyState();

    let finished = false;
    let task: Promise<boolean> | undefined;
    task = (async (): Promise<boolean> => {
      try {
        if (!entry.loaded && entry.load) {
          const mod = await entry.load();
          if (mod) this.applyLoadedModule(pluginId, mod);
          else entry.loaded = true;
        }
        // Re-check after async load in case plugin was suspended, disabled,
        // deactivated, or unregistered while loading.
        if (
          this.#entries.get(pluginId) !== entry ||
          this.faults.isSuspended(pluginId) ||
          entry.state !== 'activating' ||
          !this.#isEnabled(pluginId)
        ) {
          if (this.#entries.get(pluginId) === entry && entry.state === 'activating') {
            entry.state = this.faults.isSuspended(pluginId) ? 'suspended' : 'deactivated';
            this.#notifyState();
          }
          return false;
        }

        const ac = new AbortController();
        const disposables = new DisposableStore();
        entry.ac = ac;
        entry.disposables = disposables;

        if (entry.activate) {
          const ctx = this.#createContext(entry, ac, disposables);
          await entry.activate(ctx);
        }

        // Verify entry was not torn down during async activate().
        if (
          this.#entries.get(pluginId) !== entry ||
          this.faults.isSuspended(pluginId) ||
          entry.state !== 'activating' ||
          ac.signal.aborted ||
          !this.#isEnabled(pluginId)
        ) {
          if (entry.ac === ac) {
            this.#teardownEntry(pluginId, this.faults.isSuspended(pluginId) ? 'suspended' : 'deactivated');
          }
          return false;
        }

        entry.state = 'active';
        this.#notifyState();
        return true;
      } catch (err) {
        console.warn(`plugin ${pluginId}: activate failed`, err);
        const tripped = this.faults.recordError(pluginId, err, 'activate');
        if (this.#entries.get(pluginId) === entry) {
          this.#teardownEntry(pluginId, tripped || this.faults.isSuspended(pluginId) ? 'suspended' : 'deactivated');
        }
        return false;
      } finally {
        finished = true;
        if (task && entry.activating === task) entry.activating = undefined;
      }
    })();

    if (!finished) entry.activating = task;
    return task;
  }

  /** Activates every enabled, non-suspended plugin declaring `event` in its
   * manifest's activationEvents. */
  async activateByEvent(event: ActivationEvent): Promise<void> {
    const targets: string[] = [];
    for (const entry of this.#entries.values()) {
      if (this.faults.isSuspended(entry.id) || entry.state === 'suspended') continue;
      if (!this.#isEnabled(entry.id)) continue;
      if (entry.manifest.activationEvents.includes(event)) targets.push(entry.id);
    }
    if (targets.length === 0) return;
    await Promise.all(targets.map((id) => this.activate(id)));
  }

  /** Cleanly deactivates pluginId, aborting its signal and disposing all its
   * registered disposables and services. */
  deactivate(pluginId: string): void {
    const entry = this.#entries.get(pluginId);
    if (!entry) return;
    if (entry.state === 'suspended') return;
    this.#teardownEntry(pluginId, 'deactivated');
  }

  /** Immediately suspends pluginId, tearing down its context and marking it
   * suspended in the fault tracker. */
  suspend(pluginId: string, error?: unknown): void {
    this.#teardownEntry(pluginId, 'suspended');
    this.faults.markSuspended(pluginId, error);
  }

  /** Clears fault history, lifts suspension synchronously, and re-activates
   * pluginId cleanly if registered and enabled. */
  resume(pluginId: string): Promise<boolean> {
    this.faults.resume(pluginId);
    const entry = this.#entries.get(pluginId);
    if (!entry) return Promise.resolve(false);
    if (entry.state === 'suspended') {
      entry.state = 'registered';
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
    try {
      return fn();
    } catch (err) {
      console.warn(`plugin ${pluginId}: ${op}`, err);
      this.faults.recordError(pluginId, err, op);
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
    for (const id of [...this.#entries.keys()]) {
      this.#teardownEntry(id, 'deactivated');
    }
    this.#entries.clear();
    this.faults.reset();
    this.#notifyState();
  }
}

/** Creates an isolated PluginHost for tests. */
export function createPluginHost(opts: PluginHostOptions = {}): PluginHost {
  return new PluginHost(opts);
}

/** Global Tier-1 PluginHost singleton wired to the global serviceRegistry. */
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
