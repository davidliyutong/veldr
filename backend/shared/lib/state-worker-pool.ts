// Domain-scoped pool sharing one worker thread across stores that already
// read and write the same physical SQLite database (e.g. hub-<host>.db).
// Independent databases and one-shot maintenance tasks keep separate
// StateWorkers so faults never cross database domains.
//
// The thread is the domain's only writer until it has ended. terminate()
// cannot interrupt a system call, so a stalled thread is waited for within
// limits and never replaced: its operation may still commit.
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
  /** How long a slot's close() waits for its writes and dispose, which go on
   * after it. Below a plugin's share of the hub's shutdown (default 500 ms). */
  readonly closeGraceMs?: number;
  /** How long the pool's close() waits before it abandons the thread
   * (default 5000 ms). */
  readonly stopGraceMs?: number;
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
  /** Set once closing; resolves when the slot's accepted writes and dispose are done. */
  closing?: PromiseWithResolvers<void>;
}

type InFlight =
  | { readonly kind: 'opening'; readonly slot: SlotRecord; readonly entry: PendingCall }
  | { readonly kind: 'call'; readonly slot: SlotRecord; readonly entry: PendingCall }
  | { readonly kind: 'closing'; readonly slot: SlotRecord };

type WorkerState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running';
      readonly worker: Worker;
      inFlight: InFlight | null;
    }
  | { readonly kind: 'stopping'; readonly done: Promise<void> };

const DEFAULT_MAX_PENDING = 16;
const DEFAULT_CLOSE_GRACE_MS = 500;
const DEFAULT_STOP_GRACE_MS = 5_000;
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

/** Whether work settles within ms. Its rejection is the caller's. */
async function settlesWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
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
  private readonly stopGraceMs: number;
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
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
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

  /** Number of slots in this pool whose close has not finished. */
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

  /** Closes all remaining slots and ends the worker thread. Returns within
   * stopGraceMs also when the thread is stalled: its last operation may then
   * still commit until the process exits. */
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
      const onAbort = () => this.withdraw(entry, signal.reason);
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

  /** Rejects a call nobody waits for any longer. A write that reached the
   * worker keeps its caller until the worker has answered. */
  private withdraw(entry: PendingCall, reason: unknown): void {
    const { slot, id } = entry;
    if (entry.state === 'queued' || entry.state === 'opening') {
      if (entry.state === 'queued') slot.queue.splice(slot.queue.indexOf(entry), 1);
      slot.pending.delete(id);
      this.settle(entry, reason, true);
      return;
    }
    if (entry.state !== 'in-flight') return;
    if (!entry.write) {
      // The read keeps its place in the slot's bound until the worker
      // answers, which bounds the queue during a stall.
      entry.state = 'aborted-read';
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.reject(reason);
    }
    if (this.workerState.kind === 'running') {
      try {
        this.workerState.worker.postMessage({ type: 'cancel', id } satisfies PoolRequest);
      } catch {
        // The worker has already stopped.
      }
    }
  }

  /** @internal */
  async closeSlot(slot: SlotRecord): Promise<void> {
    if (await settlesWithin(this.beginClose(slot), this.closeGraceMs)) return;
    this.onLog?.(`state-worker-pool: slot ${slot.id} is still closing after ${this.closeGraceMs}ms`);
  }

  /** Withdraws the slot's reads and lets its accepted writes run before its dispose. */
  private beginClose(slot: SlotRecord): Promise<void> {
    if (!slot.closing) {
      slot.closing = Promise.withResolvers<void>();
      const error = new Fail('io', 500, 'the state worker has closed');
      for (const entry of [...slot.pending.values()]) if (!entry.write) this.withdraw(entry, error);
      this.pump();
    }
    return slot.closing.promise;
  }

  private finishSlot(slot: SlotRecord): void {
    this.slots.delete(slot.id);
    const idx = this.rrOrder.indexOf(slot);
    if (idx >= 0) this.rrOrder.splice(idx, 1);
    slot.closing?.resolve();
  }

  private async closePool(): Promise<void> {
    const stopped = Promise.all([...this.slots.values()].map((slot) => this.beginClose(slot))).then(() =>
      this.workerState.kind === 'stopping' ? this.workerState.done : this.stopWorker(new Fail('io', 500, 'the state worker has closed')),
    );
    if (await settlesWithin(stopped, this.stopGraceMs)) return;
    this.onLog?.(`state-worker-pool: the worker is stalled after ${this.stopGraceMs}ms; abandoning it`);
    const error = new Fail('io', 500, 'the state worker did not stop; its last operation may still complete');
    void this.stopWorker(error);
    this.failAll(error);
    for (const slot of [...this.slots.values()]) this.finishSlot(slot);
  }

  private failAll(error: Error): void {
    for (const slot of this.slots.values()) {
      slot.queue.length = 0;
      for (const entry of slot.pending.values()) this.settle(entry, error, true);
      slot.pending.clear();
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

  /** Picks the next slot with work. A closing slot goes first, so that its
   * writes and dispose precede those of a successor on the same tables.
   * Otherwise 'high' priority preempts 'normal' up to MAX_HIGH_BURST
   * consecutive turns while 'normal' work is queued, using rotate-to-back
   * round-robin within each priority tier so neither tier starves. */
  private pickNextSlot(): SlotRecord | undefined {
    const closing = this.rrOrder.filter((s) => s.closing);
    if (closing.length > 0) return closing.find((s) => s.priority === 'high') ?? closing[0];
    const find = (tier: PoolSlotPriority) => this.rrOrder.findIndex((s) => s.priority === tier && s.queue.length > 0);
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

  /** Gives the idle worker its next message. */
  private pump(): void {
    while (this.workerState.kind === 'idle' || (this.workerState.kind === 'running' && !this.workerState.inFlight)) {
      const slot = this.pickNextSlot();
      if (!slot) return;
      const entry = slot.queue.shift();
      if (!entry) {
        if (this.workerState.kind === 'running' && slot.openedOnWorker) this.dispatchClose(this.workerState, slot);
        else this.finishSlot(slot);
        continue;
      }

      let running: Extract<WorkerState, { kind: 'running' }>;
      try {
        running = this.startWorker();
      } catch (e) {
        const err = failFromSystemError(e, 'io', 500);
        // Fail all queued work promptly so no caller is stranded and we never spin-loop.
        this.failAll(err);
        continue;
      }
      if (slot.openedOnWorker) this.dispatchCall(running, slot, entry);
      else this.dispatchOpen(running, slot, entry);
    }
  }

  private dispatchOpen(running: Extract<WorkerState, { kind: 'running' }>, slot: SlotRecord, entry: PendingCall): void {
    entry.state = 'opening';
    running.inFlight = { kind: 'opening', slot, entry };
    try {
      running.worker.postMessage({ type: 'open', slot: slot.id, data: slot.data } satisfies PoolRequest);
    } catch (e) {
      this.handlePostMessageError(running, slot, entry, e);
    }
  }

  private dispatchClose(running: Extract<WorkerState, { kind: 'running' }>, slot: SlotRecord): void {
    running.inFlight = { kind: 'closing', slot };
    try {
      running.worker.postMessage({ type: 'close', slot: slot.id } satisfies PoolRequest);
    } catch {
      void this.stopWorker(new Fail('io', 500, 'the state worker stopped'));
    }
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
    void this.stopWorker(new Fail('io', 500, 'the state worker stopped'));
  }

  /** Transitions workerState: idle -> running (idempotent when already running). */
  private startWorker(): Extract<WorkerState, { kind: 'running' }> {
    if (this.workerState.kind === 'running') return this.workerState;
    const worker = this.openWorker();
    const state: Extract<WorkerState, { kind: 'running' }> = {
      kind: 'running',
      worker,
      inFlight: null,
    };
    worker.on('message', (msg: PoolReply | WorkerLog) => {
      if (this.workerState === state) this.onMessage(state, msg);
    });
    const failed = () => {
      if (this.workerState === state) void this.stopWorker(new Fail('io', 500, 'the state worker stopped'));
    };
    worker.on('error', failed).on('exit', failed);
    worker.unref();
    this.workerState = state;
    return state;
  }

  private onMessage(state: Extract<WorkerState, { kind: 'running' }>, msg: PoolReply | WorkerLog): void {
    if ('log' in msg) {
      const log = state.inFlight?.slot.onLog ?? this.onLog;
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
      if (entry.state === 'opening') {
        this.dispatchCall(state, slot, entry);
      } else {
        state.inFlight = null;
        this.pump();
      }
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
      const current = state.inFlight;
      if (current?.kind !== 'closing' || current.slot.id !== msg.slot) return;
      state.inFlight = null;
      this.finishSlot(current.slot);
      this.pump();
    }
  }

  /** Transitions workerState: running -> stopping -> idle. What was accepted
   * fails, so a broken worker never spin-loops; a later call starts another
   * thread, only after this one has ended. */
  private stopWorker(error: Error): Promise<void> {
    if (this.workerState.kind === 'stopping') return this.workerState.done;
    if (this.workerState.kind === 'idle') return Promise.resolve();
    const done = this.workerState.worker
      .terminate()
      .catch(() => {})
      .then(() => {
        this.failAll(error);
        for (const slot of this.slots.values()) slot.openedOnWorker = false;
        this.highBurst = 0;
        this.workerState = { kind: 'idle' };
        this.pump();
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

export interface ServeStateWorkerPoolOptions {
  /** Called in the close handler only after the closing slot's dispose()
   * settles and no open slots remain on the worker thread. */
  readonly onEmpty?: () => void;
}

/** Serves multiple logical store slots on one worker thread. The pool sends
 * an open, call or close only after the previous one was answered. */
export function serveStateWorkerPool(
  open: (data: unknown) => Operations | Promise<Operations>,
  opts: ServeStateWorkerPoolOptions = {},
): void {
  const port = parentPort!;
  const slots = new Map<string, Operations>();
  const active = new Map<number, AbortController>();

  port.on('message', (m: PoolRequest) => {
    if (m.type === 'cancel') {
      active.get(m.id)?.abort();
      return;
    }

    if (m.type === 'open') {
      void (async () => {
        try {
          slots.set(m.slot, await open(m.data));
          port.postMessage({ type: 'opened', slot: m.slot, ok: true } satisfies PoolReply);
        } catch (e) {
          const reply = errorReplyFields(e);
          stateLog(`state-worker-pool open ${m.slot} failed (${reply.code}): ${reply.message}`);
          port.postMessage({ type: 'opened', slot: m.slot, ...reply } satisfies PoolReply);
        }
      })();
      return;
    }

    if (m.type === 'close') {
      void (async () => {
        const ops = slots.get(m.slot);
        slots.delete(m.slot);
        let reply: PoolReply;
        try {
          await ops?.dispose?.(new AbortController().signal);
          reply = { type: 'closed', slot: m.slot, ok: true };
        } catch (e) {
          const err = errorReplyFields(e);
          stateLog(`state-worker-pool close ${m.slot} failed (${err.code}): ${err.message}`);
          reply = { type: 'closed', slot: m.slot, ...err };
        }
        if (slots.size === 0) {
          try {
            opts.onEmpty?.();
          } catch (e) {
            stateLog(`state-worker-pool onEmpty failed: ${(e as Error).message}`);
          }
        }
        port.postMessage(reply);
      })();
      return;
    }

    void (async () => {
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
      active.set(m.id, ac);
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
      }
    })();
  });
}
