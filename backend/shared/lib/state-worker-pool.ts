// Domain-scoped pool sharing one worker thread across stores that already
// read and write the same physical SQLite database (e.g. hub-<host>.db).
// Independent databases and one-shot maintenance tasks keep separate
// StateWorkers so faults never cross database domains.
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { parentPort } from 'node:worker_threads';
import { Fail } from './fail.ts';
import type { Logger } from './log.ts';
import {
  errorReplyFields,
  failFromReply,
  stateLog,
  type ClientOperationKey,
  type OperationArgs,
  type OperationResult,
  type Operations,
  type StateWorkerClient,
  type WorkerErrorReply,
  type WorkerLog,
} from './state-worker.ts';
import { failFromSystemError } from './syserr.ts';

export type PoolSlotPriority = 'high' | 'normal';

export interface StateWorkerPoolOptions {
  /** Fault-domain key (typically the resolved hub-<host>.db path). */
  readonly domain: string;
  /** Spawns a worker thread running serveStateWorkerPool. */
  readonly openWorker: () => Worker;
  /** Fallback logger for worker log lines when no slot logger applies. */
  readonly onLog?: Logger;
  /** Default per-slot pending request cap (default 16). */
  readonly maxPendingPerSlot?: number;
  /** Grace period for graceful slot close before terminating a stuck thread (default 5000 ms). */
  readonly closeGraceMs?: number;
}

export interface PoolSlotOptions {
  /** Human-readable slot label for diagnostics. */
  readonly name?: string;
  /** Scheduling priority tier ('high' preempts 'normal' after the current call). */
  readonly priority?: PoolSlotPriority;
  /** Override per-slot pending cap (defaults to pool's maxPendingPerSlot). */
  readonly maxPending?: number;
  /** Logger for worker log lines emitted while this slot runs. */
  readonly onLog?: Logger;
}

type PoolRequest =
  | { type: 'open'; slot: string; data: unknown }
  | { type: 'call'; id: number; slot: string; op: string; args: unknown[] }
  | { type: 'cancel'; id: number }
  | { type: 'close'; slot: string };

type PoolReply =
  | { type: 'opened'; slot: string; ok: true }
  | ({ type: 'opened'; slot: string } & WorkerErrorReply)
  | { type: 'result'; id: number; ok: true; value: unknown }
  | ({ type: 'result'; id: number } & WorkerErrorReply)
  | { type: 'closed'; slot: string; ok: true }
  | ({ type: 'closed'; slot: string } & WorkerErrorReply);

type CallState = 'queued' | 'opening' | 'in-flight' | 'aborted-read' | 'settled';

interface PendingCall {
  readonly id: number;
  readonly slot: SlotRecord;
  readonly write: boolean;
  readonly op: string;
  readonly args: unknown[];
  readonly signal: AbortSignal;
  state: CallState;
  readonly onAbort: () => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface SlotRecord {
  readonly id: string;
  readonly data: unknown;
  readonly priority: PoolSlotPriority;
  readonly maxPending: number;
  readonly onLog?: Logger;
  readonly queue: PendingCall[];
  readonly pending: Map<number, PendingCall>;
  openedOnWorker: boolean;
  closing?: Promise<void>;
}

interface CloseWaiter {
  readonly slot: SlotRecord;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly settle: () => void;
}

type InFlight =
  | { readonly kind: 'opening'; readonly slot: SlotRecord; readonly entry: PendingCall }
  | { readonly kind: 'call'; readonly slot: SlotRecord; readonly entry: PendingCall };

type WorkerState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running';
      readonly worker: Worker;
      inFlight: InFlight | null;
      readonly closingSlots: Map<string, CloseWaiter>;
    }
  | { readonly kind: 'stopping'; readonly done: Promise<void> };

const DEFAULT_MAX_PENDING = 16;
const DEFAULT_CLOSE_GRACE_MS = 5_000;
const MAX_HIGH_BURST = 4;

/** Canonicalizes a fault-domain key. For absolute paths, resolves the nearest
 * existing ancestor directory via realpathSync (never following a symlinked
 * leaf DB file itself, matching shared.ts) and lowercases on Windows. */
export function normalizeDomainKey(domain: string, platform: NodeJS.Platform = process.platform): string {
  if (!domain) return '';
  const win = platform === 'win32';
  const pathImpl = win ? win32 : posix;
  const isAbs = win ? win32.isAbsolute(domain) : isAbsolute(domain);
  if (!isAbs) return domain;
  const abs = platform === process.platform ? resolve(domain) : pathImpl.normalize(domain);
  let canonical = abs;
  if (platform === process.platform) {
    const tail: string[] = [basename(abs)];
    let cur = dirname(abs);
    for (;;) {
      try {
        canonical = join(realpathSync(cur), ...tail);
        break;
      } catch {
        const parent = dirname(cur);
        if (parent === cur) break;
        tail.unshift(basename(cur));
        cur = parent;
      }
    }
  }
  return win ? canonical.toLowerCase() : canonical;
}

function isPostMessageCloneError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  const { name } = error as { name: unknown };
  return name === 'DataCloneError' || name === 'TypeError';
}

export class StateWorkerPool {
  readonly domain: string;
  private readonly openWorker: () => Worker;
  private readonly onLog?: Logger;
  private readonly maxPendingPerSlot: number;
  private readonly closeGraceMs: number;
  private workerState: WorkerState = { kind: 'idle' };
  private closing?: Promise<void>;
  private nextCallId = 0;
  private nextSlotSeq = 0;
  private highBurst = 0;
  private readonly slots = new Map<string, SlotRecord>();
  private readonly rrOrder: SlotRecord[] = [];

  constructor(options: StateWorkerPoolOptions) {
    this.domain = normalizeDomainKey(options.domain);
    this.openWorker = options.openWorker;
    this.onLog = options.onLog;
    this.maxPendingPerSlot = options.maxPendingPerSlot ?? DEFAULT_MAX_PENDING;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  }

  /** True when path targets this pool's fault domain. */
  ownsDomain(path: string): boolean {
    if (!path || !this.domain) return false;
    return normalizeDomainKey(path) === this.domain;
  }

  /** Active worker thread id, or null when idle / stopping / not yet started. */
  get threadId(): number | null {
    return this.workerState.kind === 'running' ? this.workerState.worker.threadId : null;
  }

  /** Number of currently registered (unclosed) slots in this pool. */
  get activeSlots(): number {
    return this.slots.size;
  }

  /** Registers a logical store slot on this pool. Spawns lazily on first call. */
  open<M extends Operations>(data: unknown, opts: PoolSlotOptions = {}): PooledStateWorker<M> {
    if (this.closing) throw new Fail('io', 500, 'the state worker has closed');
    const label = opts.name?.trim() || 'slot';
    const id = `${label}#${++this.nextSlotSeq}`;
    const record: SlotRecord = {
      id,
      data,
      priority: opts.priority ?? 'normal',
      maxPending: opts.maxPending ?? this.maxPendingPerSlot,
      onLog: opts.onLog,
      queue: [],
      pending: new Map(),
      openedOnWorker: false,
    };
    this.slots.set(id, record);
    this.rrOrder.push(record);
    return new PooledStateWorker<M>(this, record);
  }

  /** Gracefully closes all remaining slots and terminates the worker thread. */
  close(): Promise<void> {
    return (this.closing ??= this.closePool());
  }

  /** @internal */
  async enqueue<R>(slot: SlotRecord, write: boolean, op: string, signal: AbortSignal, args: unknown[]): Promise<R> {
    signal.throwIfAborted();
    if (this.closing || slot.closing) throw new Fail('io', 500, 'the state worker has closed');
    if (slot.pending.size >= slot.maxPending) throw new Fail('busy', 409, 'the state worker is busy');
    const id = ++this.nextCallId;
    return new Promise<R>((resolve, reject) => {
      const onAbort = () => {
        if (entry.state === 'queued') {
          const idx = slot.queue.indexOf(entry);
          if (idx >= 0) slot.queue.splice(idx, 1);
          slot.pending.delete(id);
          this.settle(entry, signal.reason, true);
          return;
        }
        if (entry.state === 'opening') {
          // `{ type: 'call' }` has not been sent yet, so even a write is safe to abort immediately.
          slot.pending.delete(id);
          this.settle(entry, signal.reason, true);
          return;
        }
        if (entry.state === 'in-flight') {
          if (!write) {
            // Cancelled reads reject immediately while keeping their pending slot
            // until the worker acknowledges completion (bounding stalled queues).
            entry.state = 'aborted-read';
            entry.signal.removeEventListener('abort', entry.onAbort);
            entry.reject(signal.reason);
          }
          if (this.workerState.kind === 'running') {
            try {
              this.workerState.worker.postMessage({ type: 'cancel', id } satisfies PoolRequest);
            } catch {
              // The worker has already stopped.
            }
          }
        }
      };
      const entry: PendingCall = {
        id,
        slot,
        write,
        op,
        args,
        signal,
        state: 'queued',
        onAbort,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      slot.pending.set(id, entry);
      slot.queue.push(entry);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pump();
    });
  }

  /** @internal */
  closeSlot(slot: SlotRecord): Promise<void> {
    return (slot.closing ??= this.runCloseSlot(slot));
  }

  private async runCloseSlot(slot: SlotRecord): Promise<void> {
    const closedErr = new Fail('io', 500, 'the state worker has closed');
    this.drainQueue(slot, closedErr);

    const state = this.workerState;
    if (state.kind === 'stopping') {
      await state.done;
      this.removeSlot(slot);
      return;
    }

    const wasOpening = state.kind === 'running' && state.inFlight?.kind === 'opening' && state.inFlight.slot === slot;
    if (state.kind === 'running' && state.inFlight?.slot === slot) {
      const { entry } = state.inFlight;
      if (state.inFlight.kind === 'opening') {
        slot.pending.delete(entry.id);
        this.settle(entry, closedErr, true);
      } else {
        try {
          state.worker.postMessage({ type: 'cancel', id: entry.id } satisfies PoolRequest);
        } catch {
          // The worker has already stopped.
        }
      }
    }

    if (state.kind !== 'running' || (!slot.openedOnWorker && !wasOpening)) {
      this.removeSlot(slot);
      return;
    }

    const { worker, closingSlots } = state;
    await new Promise<void>((resolveClose) => {
      let done = false;
      const settle = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.workerState.kind === 'running' && this.workerState.worker === worker) {
          this.workerState.closingSlots.delete(slot.id);
        }
        this.removeSlot(slot);
        resolveClose();
      };
      const timer = setTimeout(() => {
        this.onLog?.(`state-worker-pool: slot ${slot.id} close timed out after ${this.closeGraceMs}ms; terminating worker`);
        void this.stopWorker(worker, new Fail('io', 500, 'the state worker timed out while closing'), false).finally(settle);
      }, this.closeGraceMs);
      closingSlots.set(slot.id, { slot, timer, settle });
      try {
        worker.postMessage({ type: 'close', slot: slot.id } satisfies PoolRequest);
      } catch {
        void this.stopWorker(worker, new Fail('io', 500, 'the state worker stopped'), true).finally(settle);
      }
    });

    this.pump();
  }

  private async closePool(): Promise<void> {
    const closedErr = new Fail('io', 500, 'the state worker has closed');
    for (const slot of this.slots.values()) this.drainQueue(slot, closedErr);
    if (this.workerState.kind === 'stopping') await this.workerState.done;
    if (this.slots.size > 0) {
      await Promise.allSettled([...this.slots.values()].map((slot) => this.closeSlot(slot)));
    }
    if (this.workerState.kind === 'running') {
      await this.stopWorker(this.workerState.worker, closedErr, true);
    } else if (this.workerState.kind === 'stopping') {
      await this.workerState.done;
    }
    this.slots.clear();
    this.rrOrder.length = 0;
  }

  private removeSlot(slot: SlotRecord): void {
    this.slots.delete(slot.id);
    const idx = this.rrOrder.indexOf(slot);
    if (idx >= 0) this.rrOrder.splice(idx, 1);
    slot.openedOnWorker = false;
  }

  private drainQueue(slot: SlotRecord, error: Error): void {
    while (slot.queue.length > 0) {
      const entry = slot.queue.shift()!;
      slot.pending.delete(entry.id);
      this.settle(entry, error, true);
    }
  }

  private settle(entry: PendingCall, outcome: unknown, isError: boolean): void {
    entry.signal.removeEventListener('abort', entry.onAbort);
    const prev = entry.state;
    entry.state = 'settled';
    if (prev === 'settled' || prev === 'aborted-read') return;
    if (entry.signal.aborted) entry.reject(entry.signal.reason);
    else if (isError) entry.reject(outcome);
    else entry.resolve(outcome);
  }

  /** Picks the next runnable slot: 'high' priority preempts 'normal' up to
   * MAX_HIGH_BURST consecutive turns while 'normal' work is queued, using
   * rotate-to-back round-robin within each priority tier so neither tier starves. */
  private pickNextSlot(): SlotRecord | undefined {
    const find = (tier: PoolSlotPriority) => this.rrOrder.findIndex((s) => s.priority === tier && !s.closing && s.queue.length > 0);
    const highIdx = find('high');
    const normalIdx = find('normal');
    let idx: number;
    if (highIdx >= 0 && (normalIdx < 0 || this.highBurst < MAX_HIGH_BURST)) {
      idx = highIdx;
      this.highBurst = normalIdx >= 0 ? this.highBurst + 1 : 0;
    } else if (normalIdx >= 0) {
      idx = normalIdx;
      this.highBurst = 0;
    } else {
      this.highBurst = 0;
      return undefined;
    }
    const [slot] = this.rrOrder.splice(idx, 1);
    this.rrOrder.push(slot!);
    return slot;
  }

  private pump(): void {
    if (this.closing || this.workerState.kind === 'stopping') return;
    if (this.workerState.kind === 'running' && (this.workerState.inFlight || this.workerState.closingSlots.size > 0)) return;
    const slot = this.pickNextSlot();
    if (!slot) return;
    const entry = slot.queue.shift()!;
    if (entry.state !== 'queued') {
      this.pump();
      return;
    }

    let running: Extract<WorkerState, { kind: 'running' }>;
    try {
      running = this.startWorker();
    } catch (e) {
      const err = failFromSystemError(e, 'io', 500);
      slot.pending.delete(entry.id);
      this.settle(entry, err, true);
      // Fail all remaining queued work promptly so no caller is stranded and we never spin-loop.
      for (const s of this.slots.values()) this.drainQueue(s, err);
      return;
    }

    if (!slot.openedOnWorker) {
      entry.state = 'opening';
      running.inFlight = { kind: 'opening', slot, entry };
      try {
        running.worker.postMessage({ type: 'open', slot: slot.id, data: slot.data } satisfies PoolRequest);
      } catch (e) {
        this.handlePostMessageError(running, slot, entry, e);
      }
      return;
    }

    this.dispatchCall(running, slot, entry);
  }

  private dispatchCall(running: Extract<WorkerState, { kind: 'running' }>, slot: SlotRecord, entry: PendingCall): void {
    entry.state = 'in-flight';
    running.inFlight = { kind: 'call', slot, entry };
    try {
      running.worker.postMessage({ type: 'call', id: entry.id, slot: slot.id, op: entry.op, args: entry.args } satisfies PoolRequest);
    } catch (e) {
      this.handlePostMessageError(running, slot, entry, e);
    }
  }

  private handlePostMessageError(
    running: Extract<WorkerState, { kind: 'running' }>,
    slot: SlotRecord,
    entry: PendingCall,
    error: unknown,
  ): void {
    if (isPostMessageCloneError(error)) {
      if (this.workerState === running) running.inFlight = null;
      slot.pending.delete(entry.id);
      this.settle(entry, error, true);
      this.pump();
      return;
    }
    void this.stopWorker(running.worker, new Fail('io', 500, 'the state worker stopped'), true);
  }

  /** Transitions workerState: idle -> running (idempotent when already running). */
  private startWorker(): Extract<WorkerState, { kind: 'running' }> {
    if (this.workerState.kind === 'running') return this.workerState;
    const worker = this.openWorker();
    const state: Extract<WorkerState, { kind: 'running' }> = {
      kind: 'running',
      worker,
      inFlight: null,
      closingSlots: new Map(),
    };
    worker.on('message', (msg: PoolReply | WorkerLog) => {
      if (this.workerState === state) this.onMessage(state, msg);
    });
    const failed = () => {
      if (this.workerState === state) {
        void this.stopWorker(worker, new Fail('io', 500, 'the state worker stopped'), true).catch((error) => this.onLog?.(String(error)));
      }
    };
    worker.on('error', failed).on('exit', failed);
    worker.unref();
    this.workerState = state;
    return state;
  }

  private onMessage(state: Extract<WorkerState, { kind: 'running' }>, msg: PoolReply | WorkerLog): void {
    if ('log' in msg) {
      const closingLog = state.closingSlots.size === 1 ? state.closingSlots.values().next().value?.slot.onLog : undefined;
      const log = state.inFlight?.slot.onLog ?? closingLog ?? this.onLog;
      log?.(msg.log);
      return;
    }

    if (msg.type === 'opened') {
      const current = state.inFlight;
      if (!current || current.kind !== 'opening' || current.slot.id !== msg.slot) return;
      const { slot, entry } = current;
      if (!msg.ok) {
        state.inFlight = null;
        slot.pending.delete(entry.id);
        this.settle(entry, failFromReply(msg), true);
        this.pump();
        return;
      }
      slot.openedOnWorker = true;
      if (entry.state !== 'opening' || slot.closing || this.closing) {
        state.inFlight = null;
        slot.pending.delete(entry.id);
        this.settle(entry, new Fail('io', 500, 'the state worker has closed'), true);
        this.pump();
        return;
      }
      if (state.closingSlots.size > 0) {
        // Hold dispatch while a sibling slot is closing so this call recovers on
        // respawn if that sibling hangs in dispose().
        state.inFlight = null;
        entry.state = 'queued';
        slot.queue.unshift(entry);
        return;
      }
      this.dispatchCall(state, slot, entry);
      return;
    }

    if (msg.type === 'result') {
      const current = state.inFlight;
      if (!current || current.kind !== 'call' || current.entry.id !== msg.id) return;
      const { slot, entry } = current;
      state.inFlight = null;
      slot.pending.delete(entry.id);
      if (msg.ok) this.settle(entry, msg.value, false);
      else this.settle(entry, failFromReply(msg), true);
      this.pump();
      return;
    }

    if (msg.type === 'closed') {
      state.closingSlots.get(msg.slot)?.settle();
    }
  }

  /** Transitions workerState: running -> stopping -> idle.
   * When failQueued is true (unexpected crash or pool close), all queued calls
   * also fail so a broken worker never spin-loops. When false (hung-slot close
   * timeout), unsent queued calls on surviving slots recover on lazy respawn. */
  private stopWorker(worker: Worker, error: Error, failQueued: boolean): Promise<void> {
    if (this.workerState.kind === 'stopping') return this.workerState.done;
    if (this.workerState.kind !== 'running' || this.workerState.worker !== worker) return Promise.resolve();
    const { inFlight, closingSlots } = this.workerState;
    const waiters = [...closingSlots.values()];
    for (const waiter of waiters) clearTimeout(waiter.timer);
    closingSlots.clear();

    const done = worker
      .terminate()
      .catch(() => {})
      .then(() => {
        if (inFlight) {
          inFlight.slot.pending.delete(inFlight.entry.id);
          this.settle(inFlight.entry, error, true);
        }
        for (const slot of this.slots.values()) {
          slot.openedOnWorker = false;
          if (failQueued || slot.closing || this.closing) {
            this.drainQueue(slot, error);
          }
        }
        this.highBurst = 0;
        this.workerState = { kind: 'idle' };
        for (const waiter of waiters) waiter.settle();
        // Lazily respawn only if a surviving slot already has queued work waiting.
        if (!failQueued && !this.closing) this.pump();
      });
    this.workerState = { kind: 'stopping', done };
    return done;
  }
}

export class PooledStateWorker<M extends Operations> implements StateWorkerClient<M> {
  private readonly pool: StateWorkerPool;
  private readonly record: SlotRecord;

  /** @internal */
  constructor(pool: StateWorkerPool, record: SlotRecord) {
    this.pool = pool;
    this.record = record;
  }

  get slot(): string {
    return this.record.id;
  }

  get threadId(): number | null {
    return this.pool.threadId;
  }

  request<K extends ClientOperationKey<M>>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>): Promise<OperationResult<M[K]>> {
    return this.pool.enqueue<OperationResult<M[K]>>(this.record, false, op, signal, args);
  }

  /** Keeps the caller's write lease until the worker acknowledges completion
   * or terminates, even on cancellation. */
  write<K extends ClientOperationKey<M>>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>): Promise<OperationResult<M[K]>> {
    return this.pool.enqueue<OperationResult<M[K]>>(this.record, true, op, signal, args);
  }

  close(): Promise<void> {
    return this.pool.closeSlot(this.record);
  }
}

/** Serves multiple logical store slots on one worker thread. Each slot is
 * opened on demand and cleanly disposed via `ops.dispose?.()` on close. */
export function serveStateWorkerPool(open: (data: unknown) => Operations | Promise<Operations>): void {
  const port = parentPort!;
  const slots = new Map<string, Operations>();
  const opening = new Map<string, Promise<Operations | undefined>>();
  const active = new Map<number, { slot: string; ac: AbortController; done: Promise<void> }>();

  port.on('message', (m: PoolRequest) => {
    if (m.type === 'cancel') {
      active.get(m.id)?.ac.abort();
      return;
    }

    if (m.type === 'open') {
      let done = false;
      let p: Promise<Operations | undefined> | undefined;
      p = (async () => {
        try {
          const ops = await open(m.data);
          slots.set(m.slot, ops);
          port.postMessage({ type: 'opened', slot: m.slot, ok: true } satisfies PoolReply);
          return ops;
        } catch (e) {
          const reply = errorReplyFields(e);
          stateLog(`state-worker-pool open ${m.slot} failed (${reply.code}): ${reply.message}`);
          port.postMessage({ type: 'opened', slot: m.slot, ...reply } satisfies PoolReply);
          return undefined;
        } finally {
          done = true;
          if (p && opening.get(m.slot) === p) opening.delete(m.slot);
        }
      })();
      if (!done) opening.set(m.slot, p);
      return;
    }

    if (m.type === 'close') {
      void (async () => {
        const pendingOpen = opening.get(m.slot);
        if (pendingOpen) await pendingOpen;
        const inflight: Promise<void>[] = [];
        for (const entry of active.values()) {
          if (entry.slot !== m.slot) continue;
          entry.ac.abort();
          inflight.push(entry.done);
        }
        if (inflight.length) await Promise.allSettled(inflight);
        const ops = slots.get(m.slot);
        slots.delete(m.slot);
        try {
          if (ops?.dispose) {
            const ac = new AbortController();
            await ops.dispose(ac.signal);
          }
          port.postMessage({ type: 'closed', slot: m.slot, ok: true } satisfies PoolReply);
        } catch (e) {
          const reply = errorReplyFields(e);
          stateLog(`state-worker-pool close ${m.slot} failed (${reply.code}): ${reply.message}`);
          port.postMessage({ type: 'closed', slot: m.slot, ...reply } satisfies PoolReply);
        }
      })();
      return;
    }

    void (async () => {
      const pendingOpen = opening.get(m.slot);
      if (pendingOpen) await pendingOpen;
      const ops = slots.get(m.slot);
      if (!ops || m.op === 'dispose' || !Object.hasOwn(ops, m.op) || typeof ops[m.op] !== 'function') {
        port.postMessage({
          type: 'result',
          id: m.id,
          ok: false,
          code: 'io',
          status: 500,
          message: ops ? `unknown state worker operation: ${m.op}` : 'the state worker has closed',
        } satisfies PoolReply);
        return;
      }
      const ac = new AbortController();
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      active.set(m.id, { slot: m.slot, ac, done });
      try {
        const run = ops[m.op] as (signal: AbortSignal, ...args: unknown[]) => unknown;
        const value = await run(ac.signal, ...m.args);
        port.postMessage({ type: 'result', id: m.id, ok: true, value } satisfies PoolReply);
      } catch (e) {
        const reply = errorReplyFields(e);
        stateLog(`state-worker ${m.op} failed (${reply.code}): ${reply.message}`);
        port.postMessage({ type: 'result', id: m.id, ...reply } satisfies PoolReply);
      } finally {
        active.delete(m.id);
        resolveDone();
      }
    })();
  });
}
