// @state work-owner-runtime | Window work authority bridge and counters | access change or authority host rebind | rebind host bridge on plugin-host load | detach listeners when unused or disposed | Window session
// @state-input window-access | Identity changes invalidate work authority and retire bound owners
// Pure workbench core for user-requested work that outlives foreground
// visibility and view unmounts (docs/features/27-plugins.md#requested-work-outlives-its-view).
// Zero React, zero toast/dialog/task UI coupling, and closed state transitions only.
import { useAccess } from '../platform/access';
import { ApiError, errorText } from './api';

export type WorkState<T = void, E = string> =
  | { readonly kind: 'running'; readonly id: number; readonly startedAt: number; readonly cancellable: boolean }
  | { readonly kind: 'done'; readonly id: number; readonly value: T; readonly finishedAt: number }
  | { readonly kind: 'failed'; readonly id: number; readonly error: E; readonly code?: string; readonly finishedAt: number }
  | { readonly kind: 'cancelled'; readonly id: number; readonly finishedAt: number };

export type WorkRunningState = Extract<WorkState<never, never>, { kind: 'running' }>;
export type WorkSettledState<T = void, E = string> = Exclude<WorkState<T, E>, { kind: 'running' }>;

export type WorkEvent<K extends string, T = void, E = string> =
  | { readonly type: 'started'; readonly key: K; readonly state: Extract<WorkState<T, E>, { kind: 'running' }> }
  | {
      readonly type: 'settled';
      readonly key: K;
      readonly state: Exclude<WorkState<T, E>, { kind: 'running' }>;
      readonly rawError?: unknown;
    }
  | { readonly type: 'removed'; readonly key: K; readonly id: number; readonly reason: 'dismiss' | 'evict' | 'authority' };

export type WorkRetain = 'none' | 'done' | 'settled';

export interface WorkRunContext {
  /** Aborted ONLY on explicit owner.cancel(key), replace mode, or authority loss (plugin/machine/access). NEVER on view unmount. */
  readonly signal: AbortSignal;
  /** Whether the captured write authority (plugin activation, window access, target machine identity) is still valid. */
  readonly permitted: () => boolean;
}

export interface WorkOwnerOptions<K extends string, E = string> {
  /** Extracts machine id from key so machine removal/replacement retires only that machine's entries. */
  readonly machineOf?: (key: K) => string | undefined;
  /** Formats thrown errors (defaults to errorText). */
  readonly formatError?: (error: unknown) => E;
  /** Max settled entries retained per owner (default: 16). */
  readonly maxSettled?: number;
}

export interface WorkRunOptions {
  /** 'dedupe' (default): ignore concurrent submits for the same key. 'replace': abort prior and start new. */
  readonly mode?: 'dedupe' | 'replace';
  /** Whether explicit user cancellation is supported (default: false). */
  readonly cancellable?: boolean;
  /** Override write authority predicate (defaults to captureWrite(machineOf(key)) or captureWrite()). */
  readonly authority?: () => boolean;
  /** Whether to retain settled states for remounting views ('none' | 'done' | 'settled'; default: 'settled'). */
  readonly retain?: WorkRetain;
}

export interface WorkResourcesSnapshot {
  readonly running: number;
  readonly draining: number;
  readonly retained: number;
  readonly started: number;
  readonly deduped: number;
  readonly replaced: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly retired: number;
  readonly evicted: number;
  readonly dismissed: number;
  readonly discarded: number;
  readonly lastSettledAgoMs: number | null;
}

export interface WorkOwner<K extends string = string, T = void, E = string> {
  /** SubscribableStore snapshot of all active and retained settled work entries. */
  getState(): Readonly<Partial<Record<K, WorkState<T, E>>>>;
  /** SubscribableStore listener registration. */
  subscribe(listener: () => void): () => void;
  /** Reads the current state of key, if any. */
  get(key: K): WorkState<T, E> | undefined;
  /** Whether key currently has an in-flight run. */
  isRunning(key: K): boolean;
  /** Starts work under key using closed transitions. Never rejects: failures settle into WorkState. */
  run(key: K, exec: (ctx: WorkRunContext) => Promise<T>, opts?: WorkRunOptions): Promise<WorkSettledState<T, E> | undefined>;
  /** Explicitly cancels a running entry for key. Returns true if an active run was cancelled. */
  cancel(key: K): boolean;
  /** Dismisses a settled entry for key (never affects running work). Returns true if dismissed. */
  dismiss(key: K): boolean;
  /** Retires all matching running and settled entries under authority loss. Returns true if any were retired. */
  retire(match?: (key: K) => boolean): boolean;
  /** Binds this owner to a plugin/window AbortSignal, access identity, and (when machineOf is set) machine presence. */
  bind(signal: AbortSignal, onReset?: () => void): void;
  /** Whether admission is currently open (true before bind or while the bound signal is live). */
  enabled(): boolean;
  /** Subscribes to lifecycle events (started, settled, removed). */
  onEvent(listener: (event: WorkEvent<K, T, E>) => void): () => void;
  /** Returns an AbortSignal aborted on lifetime, access, or key-machine loss (never on view unmount). */
  authoritySignal(key: K): AbortSignal;
  /** Extracts the machine id for key when configured. */
  machineOf(key: K): string | undefined;
}

export interface AuthorityScope<K extends string = string> {
  /** Binds this scope to a plugin/window signal, access changes, and machine removal/replacement. */
  bind(signal: AbortSignal, onRetire?: (match: (key: K) => boolean, all: boolean) => void): void;
  /** Whether admission is currently open. */
  enabled(): boolean;
  /** Replaces any prior controller for key and returns a fresh AbortSignal (already aborted if disabled). */
  acquire(key: K): AbortSignal;
  /** Aborts the active controller for key, keeping no dangling handle. */
  abort(key: K): boolean;
  /** Aborts and deletes the controller for key. */
  release(key: K): void;
  /** Retires all controllers matching predicate (default: all). */
  retire(match?: (key: K) => boolean): boolean;
  /** Returns the active acquired signal for key, if any. */
  signalOf(key: K): AbortSignal | undefined;
  /** Returns an AbortSignal aborted on lifetime, access, or key-machine loss (never on view unmount). */
  authoritySignal(key: K): AbortSignal;
  /** Captures write authority for key's machine (or window if none). */
  capture(key: K): () => boolean;
}

export interface WorkAuthorityHost {
  captureWrite(machine?: string): () => boolean;
  subscribeMachines(onMachinesChange: (lost: (machine: string) => boolean) => void): () => void;
}

const DEFAULT_MAX_SETTLED = 16;

// Window-wide counters have fixed cardinality. Never retain a key, value,
// error or owner on behalf of a diagnostic snapshot.
const counters = {
  running: 0,
  draining: 0,
  retained: 0,
  started: 0,
  deduped: 0,
  replaced: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  retired: 0,
  evicted: 0,
  dismissed: 0,
  discarded: 0,
  lastSettled: undefined as number | undefined,
};

export function workResources(): WorkResourcesSnapshot {
  const { lastSettled, ...counts } = counters;
  const now = performance.now();
  return {
    ...counts,
    lastSettledAgoMs: lastSettled === undefined ? null : Math.max(0, Math.round(now - lastSettled)),
  };
}

/** Joins machine id and key segments into a collision-free work key. */
export function workKey(machine: string, ...rest: readonly (string | number | undefined)[]): string {
  const parts = [machine];
  for (const part of rest) {
    if (part !== undefined) parts.push(String(part));
  }
  return parts.join('\0');
}

/** Extracts the leading machine id from a key built with workKey(). */
export function machineOfWorkKey(key: string): string | undefined {
  const machine = key.split('\0', 1)[0];
  return machine || undefined;
}

// ---- Shared authority bridge (wired by plugin-host/workOwner.ts so lib/ stays below state/) ----

let accessEpoch = 0;
const accessListeners = new Set<() => void>();
const offAccess = useAccess.subscribe(() => {
  accessEpoch++;
  for (const fn of [...accessListeners]) if (accessListeners.has(fn)) fn();
});

let authorityHost: WorkAuthorityHost | undefined;
const machineListeners = new Set<(lost: (machine: string) => boolean) => void>();
let stopMachineSub: (() => void) | undefined;

function syncMachineSubscription() {
  if (machineListeners.size && authorityHost && !stopMachineSub) {
    stopMachineSub = authorityHost.subscribeMachines((lost) => {
      for (const fn of [...machineListeners]) if (machineListeners.has(fn)) fn(lost);
    });
  } else if ((!machineListeners.size || !authorityHost) && stopMachineSub) {
    stopMachineSub();
    stopMachineSub = undefined;
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    offAccess();
    stopMachineSub?.();
    stopMachineSub = undefined;
  });
}

/** Wires window writeContext and machine-list subscriptions into workOwner without creating an upward lib -> state dependency. */
export function configureWorkAuthority(host: WorkAuthorityHost | undefined): void {
  if (stopMachineSub) {
    stopMachineSub();
    stopMachineSub = undefined;
  }
  authorityHost = host;
  syncMachineSubscription();
}

/** Captures write authority through the configured host bridge, falling back to access-epoch checks in isolated unit tests. */
export function captureWorkAuthority(machine?: string): () => boolean {
  if (authorityHost) return authorityHost.captureWrite(machine);
  const captured = accessEpoch;
  return () => captured === accessEpoch;
}

/** Subscribes to window access identity changes. */
export function subscribeWorkAccess(fn: () => void): () => void {
  accessListeners.add(fn);
  return () => {
    accessListeners.delete(fn);
  };
}

/** Subscribes to machine removal/replacement transitions through the configured host bridge. */
export function subscribeWorkMachines(fn: (lost: (machine: string) => boolean) => void): () => void {
  machineListeners.add(fn);
  syncMachineSubscription();
  return () => {
    machineListeners.delete(fn);
    syncMachineSubscription();
  };
}

// ---- Closed pure state transitions (Principle 4) ----

let nextRunId = 0;

function toRunning(startedAt: number, cancellable: boolean): WorkRunningState {
  return { kind: 'running', id: ++nextRunId, startedAt, cancellable };
}

function toDone<T>(running: WorkRunningState, value: T, finishedAt: number): Extract<WorkState<T, never>, { kind: 'done' }> {
  return { kind: 'done', id: running.id, value, finishedAt };
}

function toFailed<E>(
  running: WorkRunningState,
  error: E,
  code: string | undefined,
  finishedAt: number,
): Extract<WorkState<never, E>, { kind: 'failed' }> {
  return code !== undefined
    ? { kind: 'failed', id: running.id, error, code, finishedAt }
    : { kind: 'failed', id: running.id, error, finishedAt };
}

function toCancelled(running: WorkRunningState, finishedAt: number): Extract<WorkState<never, never>, { kind: 'cancelled' }> {
  return { kind: 'cancelled', id: running.id, finishedAt };
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof ApiError) return error.code;
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && (error as { name?: unknown }).name === 'AbortError';
}

// ---- Reusable authority & cancellation scope (shared by workOwner and custom domain state machines) ----

export function createAuthorityScope<K extends string = string>(
  opts: { readonly machineOf?: (key: K) => string | undefined } = {},
): AuthorityScope<K> {
  const machineOf = opts.machineOf;
  const controllers = new Map<K, AbortController>();
  let epochController = new AbortController();
  const machineControllers = new Map<string, AbortController>();

  let lifetime: AbortSignal | undefined;
  let detachBinding: (() => void) | undefined;

  const enabled = () => !lifetime?.aborted;

  function abortEpoch(keepOpen: boolean) {
    const priorEpoch = epochController;
    const priorMachines = [...machineControllers.values()];
    machineControllers.clear();
    if (keepOpen) epochController = new AbortController();
    priorEpoch.abort();
    for (const c of priorMachines) c.abort();
  }

  function retireMatching(match: (key: K) => boolean = () => true, lostMachine?: (machine: string) => boolean): boolean {
    const removed: AbortController[] = [];
    for (const [key, controller] of controllers) {
      if (!match(key)) continue;
      controllers.delete(key);
      removed.push(controller);
    }
    const lostMachineControllers: AbortController[] = [];
    if (lostMachine) {
      for (const [machine, controller] of machineControllers) {
        if (!lostMachine(machine)) continue;
        machineControllers.delete(machine);
        lostMachineControllers.push(controller);
      }
    }
    for (const c of removed) c.abort();
    for (const c of lostMachineControllers) c.abort();
    return removed.length > 0 || lostMachineControllers.length > 0;
  }

  function bind(signal: AbortSignal, onRetire?: (match: (key: K) => boolean, all: boolean) => void) {
    if (lifetime === signal) return;
    detachBinding?.();
    detachBinding = undefined;
    const replacing = !!lifetime;
    lifetime = signal;

    const retireAll = (keepOpen: boolean, notifyReset: boolean) => {
      abortEpoch(keepOpen);
      retireMatching();
      onRetire?.(() => true, notifyReset);
    };

    const onAbort = () => {
      if (lifetime !== signal) return;
      detachBinding?.();
      detachBinding = undefined;
      retireAll(false, true);
    };

    if (signal.aborted) {
      retireAll(false, true);
      return;
    }

    if (replacing) {
      retireAll(true, false);
    } else if (epochController.signal.aborted) {
      epochController = new AbortController();
    }

    const offSig = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });

    const offAcc = subscribeWorkAccess(() => {
      if (lifetime !== signal || signal.aborted) return;
      retireAll(true, true);
    });

    const offMac = machineOf
      ? subscribeWorkMachines((lost) => {
          if (lifetime !== signal || signal.aborted) return;
          const match = (key: K) => {
            const machine = machineOf(key);
            return machine !== undefined && lost(machine);
          };
          retireMatching(match, lost);
          onRetire?.(match, false);
        })
      : undefined;

    detachBinding = () => {
      offSig();
      offAcc();
      offMac?.();
    };
  }

  function acquire(key: K): AbortSignal {
    if (!enabled()) return AbortSignal.abort();
    const prior = controllers.get(key);
    const next = new AbortController();
    controllers.set(key, next);
    prior?.abort();
    return next.signal;
  }

  function abort(key: K): boolean {
    const controller = controllers.get(key);
    if (!controller) return false;
    controllers.delete(key);
    controller.abort();
    return true;
  }

  function release(key: K): void {
    const controller = controllers.get(key);
    if (!controller) return;
    controllers.delete(key);
    if (!controller.signal.aborted) controller.abort();
  }

  function retire(match?: (key: K) => boolean): boolean {
    if (!match) {
      abortEpoch(enabled());
      return retireMatching();
    }
    return retireMatching(match);
  }

  function authoritySignal(key: K): AbortSignal {
    if (!enabled()) return AbortSignal.abort();
    const machine = machineOf?.(key);
    if (machine === undefined) return epochController.signal;
    let controller = machineControllers.get(machine);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      machineControllers.set(machine, controller);
    }
    return controller.signal;
  }

  return {
    bind,
    enabled,
    acquire,
    abort,
    release,
    retire,
    signalOf: (key) => controllers.get(key)?.signal,
    authoritySignal,
    capture: (key) => captureWorkAuthority(machineOf?.(key)),
  };
}

// ---- WorkOwner factory ----

export function workOwner<K extends string = string, T = void, E = string>(opts: WorkOwnerOptions<K, E> = {}): WorkOwner<K, T, E> {
  const machineOf = opts.machineOf;
  const formatError: (error: unknown) => E = opts.formatError ?? ((error) => errorText(error) as E);
  const maxSettled = Math.max(0, Math.floor(opts.maxSettled ?? DEFAULT_MAX_SETTLED));

  type Flight = {
    readonly key: K;
    readonly state: WorkRunningState;
    readonly controller: AbortController;
    readonly retain: WorkRetain;
    readonly authority: () => boolean;
    readonly resolve: (outcome: WorkSettledState<T, E>) => void;
    executing: boolean;
  };

  const active = new Map<K, Flight>();
  const storeListeners = new Set<() => void>();
  const eventListeners = new Set<(event: WorkEvent<K, T, E>) => void>();
  const scope = createAuthorityScope<K>({ machineOf });

  let snapshot: Readonly<Partial<Record<K, WorkState<T, E>>>> = Object.freeze({});
  let ownerRunning = 0;
  let ownerRetained = 0;

  function syncRunning() {
    const next = active.size;
    if (next !== ownerRunning) {
      counters.running += next - ownerRunning;
      ownerRunning = next;
    }
  }

  function emit(event: WorkEvent<K, T, E>) {
    for (const fn of [...eventListeners]) if (eventListeners.has(fn)) fn(event);
  }

  function commitSnapshot(next: Record<string, WorkState<T, E>>) {
    let nextRetained = 0;
    for (const k of Object.keys(next)) {
      if (next[k]!.kind !== 'running') nextRetained++;
    }
    if (nextRetained !== ownerRetained) {
      counters.retained += nextRetained - ownerRetained;
      ownerRetained = nextRetained;
    }
    snapshot = Object.freeze(next) as Readonly<Partial<Record<K, WorkState<T, E>>>>;
    for (const fn of [...storeListeners]) if (storeListeners.has(fn)) fn();
  }

  function shouldRetain(retain: WorkRetain, settled: WorkSettledState<T, E>): boolean {
    if (retain === 'none' || maxSettled === 0) return false;
    if (retain === 'done') return settled.kind === 'done';
    return true;
  }

  function applySettledToMap(
    base: Readonly<Partial<Record<K, WorkState<T, E>>>>,
    key: K,
    settled: WorkSettledState<T, E>,
    retain: WorkRetain,
  ): { next: Record<string, WorkState<T, E>>; evicted: Array<{ key: K; id: number }> } {
    const next: Record<string, WorkState<T, E>> = {};
    for (const [k, v] of Object.entries(base) as Array<[string, WorkState<T, E> | undefined]>) {
      if (v !== undefined && k !== key) next[k] = v;
    }
    const evicted: Array<{ key: K; id: number }> = [];
    if (shouldRetain(retain, settled)) {
      next[key] = settled;
      const settledKeys = Object.keys(next).filter((k) => next[k]!.kind !== 'running');
      const overflow = settledKeys.length - maxSettled;
      for (let i = 0; i < overflow; i++) {
        const dropKey = settledKeys[i]! as K;
        const dropState = next[dropKey]!;
        delete next[dropKey];
        evicted.push({ key: dropKey, id: dropState.id });
      }
    }
    return { next, evicted };
  }

  function retireInternal(match: (key: K) => boolean = () => true): boolean {
    const detachedFlights: Flight[] = [];
    const removed: Array<{ key: K; id: number }> = [];
    const next: Record<string, WorkState<T, E>> = {};
    let changed = false;

    for (const [key, flight] of active) {
      if (!match(key)) continue;
      active.delete(key);
      detachedFlights.push(flight);
      if (flight.executing) counters.draining++;
      changed = true;
    }
    syncRunning();

    for (const [k, state] of Object.entries(snapshot) as Array<[string, WorkState<T, E> | undefined]>) {
      if (state === undefined) continue;
      if (match(k as K)) {
        removed.push({ key: k as K, id: state.id });
        changed = true;
      } else {
        next[k] = state;
      }
    }

    if (!changed) return false;

    const now = Date.now();
    counters.retired += removed.length;
    commitSnapshot(next);

    for (const flight of detachedFlights) {
      flight.resolve(toCancelled(flight.state, now));
      flight.controller.abort();
    }
    for (const entry of removed) {
      emit({ type: 'removed', key: entry.key, id: entry.id, reason: 'authority' });
    }
    return true;
  }

  function bind(signal: AbortSignal, onReset?: () => void) {
    scope.bind(signal, (match, all) => {
      retireInternal(match);
      if (all) onReset?.();
    });
  }

  function run(
    key: K,
    exec: (ctx: WorkRunContext) => Promise<T>,
    runOpts: WorkRunOptions = {},
  ): Promise<WorkSettledState<T, E> | undefined> {
    if (!scope.enabled()) return Promise.resolve(undefined);
    const mode = runOpts.mode ?? 'dedupe';
    const cancellable = runOpts.cancellable ?? false;
    const retain = runOpts.retain ?? 'settled';
    const authority = runOpts.authority ?? scope.capture(key);

    const previous = active.get(key);
    if (previous && mode === 'dedupe') {
      counters.deduped++;
      return Promise.resolve(undefined);
    }
    if (!authority()) return Promise.resolve(undefined);

    const now = Date.now();
    const runningState = toRunning(now, cancellable);
    const controller = new AbortController();
    let resolve!: (outcome: WorkSettledState<T, E>) => void;
    const done = new Promise<WorkSettledState<T, E>>((accept) => {
      resolve = accept;
    });

    const flight: Flight = {
      key,
      state: runningState,
      controller,
      retain,
      authority,
      resolve,
      executing: false,
    };

    // Publish the new flight BEFORE aborting a replaced predecessor so abort
    // callbacks observe consistent state and cannot clobber the replacement.
    let priorCancelled: Extract<WorkState<T, E>, { kind: 'cancelled' }> | undefined;
    if (previous) {
      counters.replaced++;
      counters.cancelled++;
      if (previous.executing) counters.draining++;
      priorCancelled = toCancelled(previous.state, now);
    }

    active.set(key, flight);
    syncRunning();
    counters.started++;

    const nextMap: Record<string, WorkState<T, E>> = {};
    for (const [k, v] of Object.entries(snapshot) as Array<[string, WorkState<T, E> | undefined]>) {
      if (v !== undefined && k !== key) nextMap[k] = v;
    }
    nextMap[key] = runningState;
    commitSnapshot(nextMap);

    if (previous && priorCancelled) {
      previous.resolve(priorCancelled);
      previous.controller.abort();
      emit({ type: 'settled', key, state: priorCancelled });
    }
    emit({ type: 'started', key, state: runningState });

    // A synchronous abort or event listener may already have replaced/retired this flight.
    if (active.get(key) !== flight) return done;

    const ctx: WorkRunContext = {
      signal: controller.signal,
      permitted: () => active.get(key) === flight && scope.enabled() && authority(),
    };

    void (async () => {
      flight.executing = true;
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        outcome = { ok: true, value: await exec(ctx) };
      } catch (error) {
        outcome = { ok: false, error };
      } finally {
        flight.executing = false;
        if (controller.signal.aborted) counters.draining = Math.max(0, counters.draining - 1);
      }

      if (active.get(key) !== flight) {
        counters.discarded++;
        return;
      }

      const finishedAt = Date.now();
      active.delete(key);
      syncRunning();

      // Lost authority on completion never publishes stale results.
      if (
        !scope.enabled() ||
        controller.signal.aborted ||
        (outcome.ok && !authority()) ||
        (!outcome.ok && !authority() && isAbortError(outcome.error))
      ) {
        const cancelled = toCancelled(flight.state, finishedAt);
        const next: Record<string, WorkState<T, E>> = {};
        for (const [k, v] of Object.entries(snapshot) as Array<[string, WorkState<T, E> | undefined]>) {
          if (v !== undefined && k !== key) next[k] = v;
        }
        counters.retired++;
        commitSnapshot(next);
        resolve(cancelled);
        emit({ type: 'removed', key, id: flight.state.id, reason: 'authority' });
        return;
      }

      let settled: WorkSettledState<T, E>;
      let rawError: unknown;
      if (outcome.ok) {
        counters.succeeded++;
        settled = toDone(flight.state, outcome.value, finishedAt);
      } else {
        counters.failed++;
        rawError = outcome.error;
        settled = toFailed(flight.state, formatError(outcome.error), errorCode(outcome.error), finishedAt);
      }
      counters.lastSettled = performance.now();

      const { next, evicted } = applySettledToMap(snapshot, key, settled, retain);
      counters.evicted += evicted.length;
      commitSnapshot(next);
      resolve(settled);
      for (const item of evicted) emit({ type: 'removed', key: item.key, id: item.id, reason: 'evict' });
      emit({ type: 'settled', key, state: settled, ...(rawError !== undefined ? { rawError } : {}) });
    })();

    return done;
  }

  function cancel(key: K): boolean {
    const flight = active.get(key);
    if (!flight) return false;
    active.delete(key);
    syncRunning();
    if (flight.executing) counters.draining++;
    counters.cancelled++;
    counters.lastSettled = performance.now();

    const finishedAt = Date.now();
    const cancelled = toCancelled(flight.state, finishedAt);
    const { next, evicted } = applySettledToMap(snapshot, key, cancelled, flight.retain);
    counters.evicted += evicted.length;
    commitSnapshot(next);

    flight.resolve(cancelled);
    flight.controller.abort();
    for (const item of evicted) emit({ type: 'removed', key: item.key, id: item.id, reason: 'evict' });
    emit({ type: 'settled', key, state: cancelled });
    return true;
  }

  function dismiss(key: K): boolean {
    const current = snapshot[key];
    if (!current || current.kind === 'running') return false;
    const next: Record<string, WorkState<T, E>> = {};
    for (const [k, v] of Object.entries(snapshot) as Array<[string, WorkState<T, E> | undefined]>) {
      if (v !== undefined && k !== key) next[k] = v;
    }
    counters.dismissed++;
    commitSnapshot(next);
    emit({ type: 'removed', key, id: current.id, reason: 'dismiss' });
    return true;
  }

  function retire(match?: (key: K) => boolean): boolean {
    scope.retire(match);
    return retireInternal(match);
  }

  return {
    getState: () => snapshot,
    subscribe: (listener) => {
      storeListeners.add(listener);
      return () => {
        storeListeners.delete(listener);
      };
    },
    get: (key) => snapshot[key],
    isRunning: (key) => active.has(key),
    run,
    cancel,
    dismiss,
    retire,
    bind,
    enabled: scope.enabled,
    onEvent: (listener) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    authoritySignal: scope.authoritySignal,
    machineOf: (key) => machineOf?.(key),
  };
}
