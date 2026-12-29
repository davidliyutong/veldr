// Shared channel phase, timed pending request, and attachment lifecycle state
// machines for the Mobile PWA's WebSocket channels (TermChannel, ChatChannel).
//
// Each attachment moves along a single discriminated union:
//   preparing -> awaiting -> attached -> detached
//               \---------\-----------/
// Every transition out of preparing/awaiting settles its promise and clears its
// timeout exactly once. Late wire responses for timed-out, detached, or
// superseded generations fail to match the active entry and are ignored cleanly.
import type { HublinkChannel } from '../transport/bridge.ts';

// ---- Transport channel phase ----

export type PendingWrite = (channel?: HublinkChannel) => void;

export type ChannelPhase =
  | { readonly kind: 'opening'; readonly pending: Set<PendingWrite> }
  | { readonly kind: 'open'; readonly channel: HublinkChannel }
  | { readonly kind: 'closed' };

export function createOpeningChannelPhase(): ChannelPhase {
  return { kind: 'opening', pending: new Set() };
}

export function transitionChannelOpen(phase: ChannelPhase, channel: HublinkChannel): ChannelPhase {
  if (phase.kind !== 'opening') return phase;
  return { kind: 'open', channel };
}

export function transitionChannelClosed(phase: ChannelPhase): {
  readonly phase: ChannelPhase;
  readonly closeChannel?: HublinkChannel;
  readonly abortedWrites: PendingWrite[];
} {
  if (phase.kind === 'closed') return { phase, abortedWrites: [] };
  if (phase.kind === 'open') {
    return {
      phase: { kind: 'closed' },
      ...(phase.channel.state !== 'closed' ? { closeChannel: phase.channel } : {}),
      abortedWrites: [],
    };
  }
  const abortedWrites = [...phase.pending];
  phase.pending.clear();
  return { phase: { kind: 'closed' }, abortedWrites };
}

// ---- Single-settlement timed waiters ----

export interface TimedWaiter<T> {
  readonly promise: Promise<T>;
  resolve(value: T): boolean;
  reject(err: Error): boolean;
}

export function createTimedWaiter<T>(timeoutMs: number, onTimeout: () => Error, onSettled?: () => void): TimedWaiter<T> {
  let done = false;
  let resolveFn!: (value: T) => void;
  let rejectFn!: (err: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  // Detach/close can reject before the caller awaits; keep the promise rejected
  // for callers without triggering Node's unhandled-rejection hook.
  promise.catch(() => {});
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    onSettled?.();
    rejectFn(onTimeout());
  }, timeoutMs);
  const finish = (apply: () => void): boolean => {
    if (done) return false;
    done = true;
    clearTimeout(timer);
    onSettled?.();
    apply();
    return true;
  };
  return {
    promise,
    resolve: (value) => finish(() => resolveFn(value)),
    reject: (err) => finish(() => rejectFn(err)),
  };
}

export class PendingRequests<K, V> {
  private readonly items = new Map<K, TimedWaiter<V>>();

  get size(): number {
    return this.items.size;
  }

  has(key: K): boolean {
    return this.items.has(key);
  }

  add(key: K, timeoutMs: number, onTimeout: () => Error): Promise<V> {
    const waiter = createTimedWaiter<V>(timeoutMs, onTimeout, () => {
      if (this.items.get(key) === waiter) this.items.delete(key);
    });
    this.items.set(key, waiter);
    return waiter.promise;
  }

  resolve(key: K, value: V): boolean {
    const waiter = this.items.get(key);
    if (!waiter) return false;
    this.items.delete(key);
    return waiter.resolve(value);
  }

  reject(key: K, err: Error): boolean {
    const waiter = this.items.get(key);
    if (!waiter) return false;
    this.items.delete(key);
    return waiter.reject(err);
  }

  rejectAll(err: Error): void {
    const waiters = [...this.items.values()];
    this.items.clear();
    for (const waiter of waiters) waiter.reject(err);
  }
}

// ---- Unified attachment phase & table ----

export type DetachReason = 'local' | 'remote' | 'timeout' | 'error' | 'channel_closed';

export type AttachmentPhase<TRequestId, TBinding, TResult> =
  | {
      readonly kind: 'preparing';
      readonly resolve: (value: TResult) => void;
      readonly reject: (err: Error) => void;
    }
  | {
      readonly kind: 'awaiting';
      readonly requestId: TRequestId;
      readonly resolve: (value: TResult) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  | {
      readonly kind: 'attached';
      readonly binding: TBinding;
      readonly result: TResult;
    }
  | {
      readonly kind: 'detached';
      readonly reason: DetachReason;
    };

export interface AttachmentEntry<TMeta, TRequestId, TBinding, TResult> {
  slotKey: string;
  readonly gen: number;
  readonly meta: TMeta;
  readonly ready: Promise<TResult>;
  phase: AttachmentPhase<TRequestId, TBinding, TResult>;
}

export interface DetachedAttachment<TMeta, TRequestId, TBinding, TResult> {
  readonly entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>;
  readonly previousPhase: 'preparing' | 'awaiting' | 'attached';
  readonly requestId?: TRequestId;
  readonly binding?: TBinding;
}

export function createPreparingPhase<TRequestId, TBinding, TResult>(): {
  readonly ready: Promise<TResult>;
  readonly phase: Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'preparing' }>;
} {
  let resolve!: (value: TResult) => void;
  let reject!: (err: Error) => void;
  const ready = new Promise<TResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  ready.catch(() => {});
  return { ready, phase: { kind: 'preparing', resolve, reject } };
}

export function transitionAttachmentToAwaiting<TRequestId, TBinding, TResult>(
  phase: Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'preparing' }>,
  requestId: TRequestId,
  timer: ReturnType<typeof setTimeout>,
): Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'awaiting' }> {
  return {
    kind: 'awaiting',
    requestId,
    resolve: phase.resolve,
    reject: phase.reject,
    timer,
  };
}

export function transitionAttachmentToAttached<TRequestId, TBinding, TResult>(
  phase: Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'awaiting' }>,
  binding: TBinding,
  result: TResult,
): Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'attached' }> {
  clearTimeout(phase.timer);
  phase.resolve(result);
  return {
    kind: 'attached',
    binding,
    result,
  };
}

export function transitionAttachmentToDetached<TRequestId, TBinding, TResult>(
  phase: AttachmentPhase<TRequestId, TBinding, TResult>,
  reason: DetachReason,
  err?: Error,
):
  | {
      readonly previousPhase: 'preparing';
      readonly phase: Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'detached' }>;
    }
  | {
      readonly previousPhase: 'awaiting';
      readonly requestId: TRequestId;
      readonly phase: Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'detached' }>;
    }
  | {
      readonly previousPhase: 'attached';
      readonly binding: TBinding;
      readonly phase: Extract<AttachmentPhase<TRequestId, TBinding, TResult>, { readonly kind: 'detached' }>;
    }
  | undefined {
  switch (phase.kind) {
    case 'preparing':
      phase.reject(err ?? new Error(`attachment detached (${reason})`));
      return { previousPhase: 'preparing', phase: { kind: 'detached', reason } };
    case 'awaiting':
      clearTimeout(phase.timer);
      phase.reject(err ?? new Error(`attachment detached (${reason})`));
      return { previousPhase: 'awaiting', requestId: phase.requestId, phase: { kind: 'detached', reason } };
    case 'attached':
      return { previousPhase: 'attached', binding: phase.binding, phase: { kind: 'detached', reason } };
    case 'detached':
      return undefined;
  }
}

export class AttachmentTable<TMeta, TRequestId, TBinding, TResult> {
  private nextGen = 0;
  private readonly slots = new Map<string, AttachmentEntry<TMeta, TRequestId, TBinding, TResult>>();
  private readonly pending = new Map<TRequestId, AttachmentEntry<TMeta, TRequestId, TBinding, TResult>>();
  private readonly bindings = new Map<TBinding, AttachmentEntry<TMeta, TRequestId, TBinding, TResult>>();
  private readonly onDetach?: (entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>, reason: DetachReason) => void;

  constructor(onDetach?: (entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>, reason: DetachReason) => void) {
    this.onDetach = onDetach;
  }

  getSlot(slotKey: string): AttachmentEntry<TMeta, TRequestId, TBinding, TResult> | undefined {
    return this.slots.get(slotKey);
  }

  getByBinding(binding: TBinding): AttachmentEntry<TMeta, TRequestId, TBinding, TResult> | undefined {
    return this.bindings.get(binding);
  }

  hasRequest(requestId: TRequestId): boolean {
    return this.pending.has(requestId);
  }

  isActive(entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>): boolean {
    return entry.phase.kind !== 'detached' && this.slots.get(entry.slotKey) === entry;
  }

  isPreparing(entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>): boolean {
    return entry.phase.kind === 'preparing' && this.slots.get(entry.slotKey) === entry;
  }

  findActive(
    predicate: (entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>) => boolean,
  ): AttachmentEntry<TMeta, TRequestId, TBinding, TResult> | undefined {
    for (const entry of this.slots.values()) if (predicate(entry)) return entry;
    return undefined;
  }

  /** Re-keys an active entry to a free slot without disturbing its phase,
   * pending request id, or stream binding (e.g. demoting a view slot to a
   * draining slot so a fresh view attach can occupy the original slot). */
  moveSlot(fromSlotKey: string, toSlotKey: string): AttachmentEntry<TMeta, TRequestId, TBinding, TResult> | undefined {
    const entry = this.slots.get(fromSlotKey);
    if (!entry || entry.phase.kind === 'detached') return undefined;
    if (fromSlotKey === toSlotKey) return entry;
    if (this.slots.has(toSlotKey)) throw new Error(`AttachmentTable slot already occupied: ${toSlotKey}`);
    this.slots.delete(fromSlotKey);
    entry.slotKey = toSlotKey;
    this.slots.set(toSlotKey, entry);
    return entry;
  }

  beginPreparing(slotKey: string, meta: TMeta): AttachmentEntry<TMeta, TRequestId, TBinding, TResult> {
    const { ready, phase } = createPreparingPhase<TRequestId, TBinding, TResult>();
    const entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult> = {
      slotKey,
      gen: ++this.nextGen,
      meta,
      ready,
      phase,
    };
    this.slots.set(slotKey, entry);
    return entry;
  }

  dispatch(
    entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>,
    requestId: TRequestId,
    timeoutMs: number,
    onTimeout: () => Error,
  ): boolean {
    if (entry.phase.kind !== 'preparing' || this.slots.get(entry.slotKey) !== entry) return false;
    const timer = setTimeout(() => {
      this.evict(entry, 'timeout', onTimeout());
    }, timeoutMs);
    entry.phase = transitionAttachmentToAwaiting(entry.phase, requestId, timer);
    this.pending.set(requestId, entry);
    return true;
  }

  beginAwaiting(
    slotKey: string,
    requestId: TRequestId,
    meta: TMeta,
    timeoutMs: number,
    onTimeout: () => Error,
  ): AttachmentEntry<TMeta, TRequestId, TBinding, TResult> {
    const entry = this.beginPreparing(slotKey, meta);
    this.dispatch(entry, requestId, timeoutMs, onTimeout);
    return entry;
  }

  confirmByRequest(
    requestId: TRequestId,
    binding: TBinding,
    buildResult: (meta: TMeta) => TResult,
  ): { readonly entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>; readonly result: TResult } | undefined {
    const entry = this.pending.get(requestId);
    if (!entry || entry.phase.kind !== 'awaiting' || entry.phase.requestId !== requestId || this.slots.get(entry.slotKey) !== entry) {
      return undefined;
    }
    this.pending.delete(requestId);
    const result = buildResult(entry.meta);
    entry.phase = transitionAttachmentToAttached(entry.phase, binding, result);
    this.bindings.set(binding, entry);
    return { entry, result };
  }

  failByRequest(requestId: TRequestId, err: Error): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    return this.evict(entry, 'error', err);
  }

  failByEntry(
    entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>,
    err: Error,
  ): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    if (entry.phase.kind !== 'preparing' && entry.phase.kind !== 'awaiting') return undefined;
    return this.evict(entry, 'error', err);
  }

  detachSlot(slotKey: string, err?: Error): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    const entry = this.slots.get(slotKey);
    if (!entry) return undefined;
    return this.evict(entry, 'local', err);
  }

  detachEntry(
    entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>,
    err?: Error,
  ): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    return this.evict(entry, 'local', err);
  }

  evictByBinding(binding: TBinding, err?: Error): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    const entry = this.bindings.get(binding);
    if (!entry) return undefined;
    return this.evict(entry, 'remote', err);
  }

  evictByRequestOrBinding(id: TRequestId & TBinding, err?: Error): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    const entry = this.pending.get(id) ?? this.bindings.get(id);
    if (!entry) return undefined;
    return this.evict(entry, 'remote', err);
  }

  closeAll(err: Error): DetachedAttachment<TMeta, TRequestId, TBinding, TResult>[] {
    const active = [...this.slots.values()];
    const closed: DetachedAttachment<TMeta, TRequestId, TBinding, TResult>[] = [];
    for (const entry of active) {
      const detached = this.evict(entry, 'channel_closed', err);
      if (detached) closed.push(detached);
    }
    this.slots.clear();
    this.pending.clear();
    this.bindings.clear();
    return closed;
  }

  private evict(
    entry: AttachmentEntry<TMeta, TRequestId, TBinding, TResult>,
    reason: DetachReason,
    err?: Error,
  ): DetachedAttachment<TMeta, TRequestId, TBinding, TResult> | undefined {
    const next = transitionAttachmentToDetached(entry.phase, reason, err);
    if (!next) return undefined;
    entry.phase = next.phase;
    if (this.slots.get(entry.slotKey) === entry) this.slots.delete(entry.slotKey);
    if (next.previousPhase === 'awaiting' && this.pending.get(next.requestId) === entry) {
      this.pending.delete(next.requestId);
    }
    if (next.previousPhase === 'attached' && this.bindings.get(next.binding) === entry) {
      this.bindings.delete(next.binding);
    }
    this.onDetach?.(entry, reason);
    return {
      entry,
      previousPhase: next.previousPhase,
      ...(next.previousPhase === 'awaiting' ? { requestId: next.requestId } : {}),
      ...(next.previousPhase === 'attached' ? { binding: next.binding } : {}),
    };
  }
}
