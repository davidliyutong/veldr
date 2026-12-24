// Domain-scoped pool sharing one worker thread across stores that already
// read and write the same physical SQLite database (e.g. hub-<host>.db).
// Independent databases and one-shot maintenance tasks keep separate
// StateWorkers so faults never cross database domains.
import { isAbsolute, resolve } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { parentPort } from 'node:worker_threads';
import { Fail } from './fail.ts';
import type { Logger } from './log.ts';
import { stateLog, type OperationArgs, type OperationResult, type Operations, type StateWorkerClient } from './state-worker.ts';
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

type WorkerLog = { log: string };

type PoolRequest =
  | { type: 'open'; slot: string; data: unknown }
  | { type: 'call'; id: number; slot: string; op: string; args: unknown[] }
  | { type: 'cancel'; id: number }
  | { type: 'close'; slot: string };

type ErrorFields = { ok: false; code: string; status: number; message: string; detail?: string };

type PoolReply =
  | { type: 'opened'; slot: string; ok: true }
  | ({ type: 'opened'; slot: string } & ErrorFields)
  | { type: 'result'; id: number; ok: true; value: unknown }
  | ({ type: 'result'; id: number } & ErrorFields)
  | { type: 'closed'; slot: string; ok: true }
  | ({ type: 'closed'; slot: string } & ErrorFields);

interface PendingCall {
  readonly id: number;
  readonly slot: SlotRecord;
  readonly write: boolean;
  readonly op: string;
  readonly args: unknown[];
  readonly signal: AbortSignal;
  state: 'queued' | 'opening' | 'in-flight' | 'settled';
  callerSettled: boolean;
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
  readonly worker: Worker;
  readonly slot: SlotRecord;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly settle: () => void;
}

type InFlight =
  | { readonly kind: 'opening'; readonly slot: SlotRecord; readonly entry: PendingCall }
  | { readonly kind: 'call'; readonly slot: SlotRecord; readonly entry: PendingCall };

const DEFAULT_MAX_PENDING = 16;
const DEFAULT_CLOSE_GRACE_MS = 5_000;

function normalizeDomain(domain: string): string {
  return domain && isAbsolute(domain) ? resolve(domain) : domain;
}

function failOf(r: ErrorFields): Fail {
  return new Fail(r.code, r.status, r.message, r.detail ? { detail: r.detail } : {});
}

export class StateWorkerPool {
  readonly domain: string;
  private readonly openWorker: () => Worker;
  private readonly onLog?: Logger;
  private readonly maxPendingPerSlot: number;
  private readonly closeGraceMs: number;
  private thread: Worker | null = null;
  private stopping?: Promise<void>;
  private closing?: Promise<void>;
  private nextCallId = 0;
  private nextSlotSeq = 0;
  private readonly slots = new Map<string, SlotRecord>();
  private readonly rrOrder: SlotRecord[] = [];
  private inFlight: InFlight | null = null;
  private readonly closingSlots = new Map<string, CloseWaiter>();

  constructor(options: StateWorkerPoolOptions) {
    this.domain = normalizeDomain(options.domain);
    this.openWorker = options.openWorker;
    this.onLog = options.onLog;
    this.maxPendingPerSlot = options.maxPendingPerSlot ?? DEFAULT_MAX_PENDING;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  }

  /** True when path targets this pool's fault domain. */
  ownsDomain(path: string): boolean {
    if (!path || !this.domain) return false;
    return normalizeDomain(path) === this.domain;
  }

  /** Active worker thread id, or null when idle / not yet started. */
  get threadId(): number | null {
    return this.thread ? this.thread.threadId : null;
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
          this.settleCaller(entry, signal.reason, true);
          slot.pending.delete(id);
          entry.state = 'settled';
          return;
        }
        if (entry.state === 'opening') {
          // `{ type: 'call' }` has not been sent yet, so even a write is safe to abort immediately.
          this.settleCaller(entry, signal.reason, true);
          slot.pending.delete(id);
          entry.state = 'settled';
          return;
        }
        if (entry.state === 'in-flight') {
          if (!write) {
            // Cancelled reads reject immediately while keeping their pending slot
            // until the worker acknowledges completion (bounding stalled queues).
            this.settleCaller(entry, signal.reason, true);
          }
          const worker = this.thread;
          if (worker) {
            try {
              worker.postMessage({ type: 'cancel', id } satisfies PoolRequest);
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
        callerSettled: false,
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
    // Cancel an in-flight call belonging to this slot if one is running.
    if (this.inFlight?.slot === slot) {
      const { entry } = this.inFlight;
      if (this.inFlight.kind === 'opening') {
        this.settleCaller(entry, closedErr, true);
        slot.pending.delete(entry.id);
        entry.state = 'settled';
      } else if (this.thread) {
        try {
          this.thread.postMessage({ type: 'cancel', id: entry.id } satisfies PoolRequest);
        } catch {
          // The worker has already stopped.
        }
      }
    }

    const wasOpening = this.inFlight?.kind === 'opening' && this.inFlight.slot === slot;
    const worker = this.thread;
    if (!worker || (!slot.openedOnWorker && !wasOpening)) {
      if (this.stopping) await this.stopping;
      this.removeSlot(slot);
      return;
    }

    await new Promise<void>((resolveClose) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.closingSlots.get(slot.id)?.worker === worker) this.closingSlots.delete(slot.id);
        resolveClose();
      };
      const timer = setTimeout(() => {
        this.onLog?.(`state-worker-pool: slot ${slot.id} close timed out after ${this.closeGraceMs}ms; terminating worker`);
        void this.terminateStuckWorker(worker, new Fail('io', 500, 'the state worker timed out while closing')).finally(settle);
      }, this.closeGraceMs);
      this.closingSlots.set(slot.id, { worker, slot, timer, settle });
      try {
        worker.postMessage({ type: 'close', slot: slot.id } satisfies PoolRequest);
      } catch {
        // Worker exited before close could be posted.
        void this.handleWorkerCrash(worker).finally(settle);
      }
    });

    this.removeSlot(slot);
    this.pump();
  }

  private async closePool(): Promise<void> {
    const closedErr = new Fail('io', 500, 'the state worker has closed');
    for (const slot of this.slots.values()) this.drainQueue(slot, closedErr);
    if (this.stopping) await this.stopping;
    if (this.slots.size > 0) {
      await Promise.allSettled([...this.slots.values()].map((slot) => this.closeSlot(slot)));
    }
    const worker = this.thread;
    if (worker) {
      await this.terminateWorker(worker, closedErr, true);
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
      entry.state = 'settled';
      this.settleCaller(entry, error, true);
    }
  }

  private settleCaller(entry: PendingCall, outcome: unknown, isError: boolean): void {
    entry.signal.removeEventListener('abort', entry.onAbort);
    if (entry.callerSettled) return;
    entry.callerSettled = true;
    if (entry.signal.aborted) entry.reject(entry.signal.reason);
    else if (isError) entry.reject(outcome);
    else entry.resolve(outcome);
  }

  /** Picks the next runnable slot: 'high' priority first, then 'normal',
   * using rotate-to-back round-robin within each priority tier. */
  private pickNextSlot(): SlotRecord | undefined {
    for (const tier of ['high', 'normal'] as const) {
      const idx = this.rrOrder.findIndex((s) => s.priority === tier && !s.closing && s.queue.length > 0);
      if (idx >= 0) {
        const [slot] = this.rrOrder.splice(idx, 1);
        this.rrOrder.push(slot!);
        return slot;
      }
    }
    return undefined;
  }

  private pump(): void {
    if (this.inFlight || this.stopping || this.closing || this.closingSlots.size > 0) return;
    const slot = this.pickNextSlot();
    if (!slot) return;
    const entry = slot.queue.shift()!;
    if (entry.state !== 'queued') {
      this.pump();
      return;
    }

    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (e) {
      slot.pending.delete(entry.id);
      entry.state = 'settled';
      this.settleCaller(entry, failFromSystemError(e, 'io', 500), true);
      return;
    }

    if (!slot.openedOnWorker) {
      entry.state = 'opening';
      this.inFlight = { kind: 'opening', slot, entry };
      try {
        worker.postMessage({ type: 'open', slot: slot.id, data: slot.data } satisfies PoolRequest);
      } catch {
        void this.handleWorkerCrash(worker);
      }
      return;
    }

    this.dispatchCall(worker, slot, entry);
  }

  private dispatchCall(worker: Worker, slot: SlotRecord, entry: PendingCall): void {
    entry.state = 'in-flight';
    this.inFlight = { kind: 'call', slot, entry };
    try {
      worker.postMessage({ type: 'call', id: entry.id, slot: slot.id, op: entry.op, args: entry.args } satisfies PoolRequest);
    } catch {
      void this.handleWorkerCrash(worker);
    }
  }

  private ensureWorker(): Worker {
    if (this.thread) return this.thread;
    const worker = this.openWorker();
    worker.on('message', (msg: PoolReply | WorkerLog) => {
      if (this.thread !== worker) return;
      this.onMessage(worker, msg);
    });
    const failed = () => {
      if (this.thread === worker) {
        void this.handleWorkerCrash(worker).catch((error) => this.onLog?.(String(error)));
      }
    };
    worker.on('error', failed).on('exit', failed);
    worker.unref();
    this.thread = worker;
    return worker;
  }

  private onMessage(worker: Worker, msg: PoolReply | WorkerLog): void {
    if ('log' in msg) {
      const closingLog = this.closingSlots.size === 1 ? this.closingSlots.values().next().value?.slot.onLog : undefined;
      const log = this.inFlight?.slot.onLog ?? closingLog ?? this.onLog;
      log?.(msg.log);
      return;
    }

    if (msg.type === 'opened') {
      const current = this.inFlight;
      if (!current || current.kind !== 'opening' || current.slot.id !== msg.slot) return;
      const { slot, entry } = current;
      if (!msg.ok) {
        this.inFlight = null;
        slot.pending.delete(entry.id);
        entry.state = 'settled';
        this.settleCaller(entry, failOf(msg), true);
        this.pump();
        return;
      }
      slot.openedOnWorker = true;
      if (entry.state === 'settled' || slot.closing || this.closing) {
        this.inFlight = null;
        if (entry.state !== 'settled') {
          slot.pending.delete(entry.id);
          entry.state = 'settled';
          this.settleCaller(entry, new Fail('io', 500, 'the state worker has closed'), true);
        }
        this.pump();
        return;
      }
      this.dispatchCall(worker, slot, entry);
      return;
    }

    if (msg.type === 'result') {
      const current = this.inFlight;
      if (!current || current.kind !== 'call' || current.entry.id !== msg.id) return;
      const { slot, entry } = current;
      this.inFlight = null;
      slot.pending.delete(entry.id);
      entry.state = 'settled';
      if (msg.ok) this.settleCaller(entry, msg.value, false);
      else this.settleCaller(entry, failOf(msg), true);
      this.pump();
      return;
    }

    if (msg.type === 'closed') {
      const waiter = this.closingSlots.get(msg.slot);
      if (waiter && waiter.worker === worker) waiter.settle();
    }
  }

  private handleWorkerCrash(worker: Worker): Promise<void> {
    // On an unexpected worker exit/crash, fail all pending calls (in-flight and queued)
    // so a failing worker script can never spin-loop respawning. Surviving slots stay
    // registered and lazily respawn on their next explicit call.
    return this.terminateWorker(worker, new Fail('io', 500, 'the state worker stopped'), true);
  }

  private terminateStuckWorker(worker: Worker, error: Error): Promise<void> {
    // On a hung-slot close timeout, fail in-flight calls on the terminated thread while
    // preserving unsent queued calls on surviving slots so they recover on lazy respawn.
    return this.terminateWorker(worker, error, false);
  }

  private terminateWorker(worker: Worker, error: Error, failQueued: boolean): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.thread !== worker) return Promise.resolve();
    this.thread = null;
    const inflight = this.inFlight;
    this.inFlight = null;
    const waiters: CloseWaiter[] = [];
    for (const [slotId, waiter] of this.closingSlots) {
      if (waiter.worker === worker) {
        clearTimeout(waiter.timer);
        waiters.push(waiter);
        this.closingSlots.delete(slotId);
      }
    }

    const done = worker
      .terminate()
      .catch(() => {})
      .then(() => {
        if (inflight) {
          inflight.slot.pending.delete(inflight.entry.id);
          inflight.entry.state = 'settled';
          this.settleCaller(inflight.entry, error, true);
        }
        for (const slot of this.slots.values()) {
          slot.openedOnWorker = false;
          if (failQueued || slot.closing || this.closing) {
            this.drainQueue(slot, error);
          }
        }
        for (const waiter of waiters) waiter.settle();
        this.stopping = undefined;
        // Lazily respawn only if a surviving slot already has queued work waiting.
        if (!failQueued && !this.closing) this.pump();
      });
    this.stopping = done;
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

  request<K extends keyof M & string>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>): Promise<OperationResult<M[K]>> {
    return this.pool.enqueue<OperationResult<M[K]>>(this.record, false, op, signal, args);
  }

  /** Keeps the caller's write lease until the worker acknowledges completion
   * or terminates, even on cancellation. */
  write<K extends keyof M & string>(op: K, signal: AbortSignal, ...args: OperationArgs<M[K]>): Promise<OperationResult<M[K]>> {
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
      const p = (async () => {
        try {
          const ops = await open(m.data);
          slots.set(m.slot, ops);
          port.postMessage({ type: 'opened', slot: m.slot, ok: true } satisfies PoolReply);
          return ops;
        } catch (e) {
          const err = failFromSystemError(e, 'io', 500);
          stateLog(`state-worker-pool open ${m.slot} failed (${err.code}): ${err.message}`);
          port.postMessage({
            type: 'opened',
            slot: m.slot,
            ok: false,
            code: err.code,
            status: err.status,
            message: err.message,
            ...(err.detail ? { detail: err.detail } : {}),
          } satisfies PoolReply);
          return undefined;
        } finally {
          opening.delete(m.slot);
        }
      })();
      opening.set(m.slot, p);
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
          const err = failFromSystemError(e, 'io', 500);
          stateLog(`state-worker-pool close ${m.slot} failed (${err.code}): ${err.message}`);
          port.postMessage({
            type: 'closed',
            slot: m.slot,
            ok: false,
            code: err.code,
            status: err.status,
            message: err.message,
            ...(err.detail ? { detail: err.detail } : {}),
          } satisfies PoolReply);
        }
      })();
      return;
    }

    void (async () => {
      const pendingOpen = opening.get(m.slot);
      if (pendingOpen) await pendingOpen;
      const ops = slots.get(m.slot);
      if (!ops || typeof ops[m.op] !== 'function') {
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
        const err = failFromSystemError(e, 'io', 500);
        stateLog(`state-worker ${m.op} failed (${err.code}): ${err.message}`);
        port.postMessage({
          type: 'result',
          id: m.id,
          ok: false,
          code: err.code,
          status: err.status,
          message: err.message,
          ...(err.detail ? { detail: err.detail } : {}),
        } satisfies PoolReply);
      } finally {
        active.delete(m.id);
        resolveDone();
      }
    })();
  });
}
