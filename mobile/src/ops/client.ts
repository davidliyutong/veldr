// Mobile Operations Client with:
//   1. Strict versioned mobile v1 allowlist enforcement (`assertAllowedMobileOp`)
//   2. Separate bounded queues for `control` commands, `terminal` inputs and
//      `poll` transcript pages (whose long poll waits seconds for the next),
//      each with a bounded number of operations in flight; an operation
//      given an AbortSignal leaves its queue, or the link, when it aborts
//   3. Reconnect Safety Invariant (PLAN.md §8.4):
//        On disconnect, EVERY in-flight (and unsent queued) approval, chat submission,
//        or terminal input whose outcome is unknown transitions to `uncertain` state
//        and is NEVER automatically resent on reconnect. Only explicit user action
//        (`explicitlyResendUncertainAction` or `dismissUncertainAction`) can resolve it.
//
// All operation metadata (queue routing, mutating category, target id, summary)
// comes from the single declarative table in `./table.ts`.

import type { UncertainActionRecord } from '../storage/idb.ts';
import { assertAllowedMobileOp, mutatingCategoryOf, queueKindOf } from './allowlist.ts';
import { HubOpError, type MobileOpEvent, type MobileOpLink } from './hubTypes.ts';
import { BoundedQueue, type BoundedQueueStats, type QueueOverflowPolicy } from './queues.ts';
import {
  MOBILE_OP_SET_VERSION,
  MOBILE_OP_TABLE,
  inferUncertainOp,
  terminalPayload,
  type EmptyParamOp,
  type MobileAllowedOp,
  type MobileMutatingCategory,
  type MobileOpParams,
  type MobileQueueKind,
} from './table.ts';

export { terminalPayload };

export const DEFAULT_CONTROL_QUEUE_MAX_ITEMS = 64;
export const DEFAULT_CONTROL_QUEUE_MAX_BYTES = 256 * 1024;
export const DEFAULT_TERMINAL_QUEUE_MAX_ITEMS = 128;
export const DEFAULT_TERMINAL_QUEUE_MAX_BYTES = 64 * 1024;
export const DEFAULT_POLL_QUEUE_MAX_ITEMS = 4;
export const DEFAULT_POLL_QUEUE_MAX_BYTES = 16 * 1024;
/** Operations of a queue the link carries at once; the rest wait queued.
 * A transcript's: the long poll of the preview on screen and a page read
 * beside it (an earlier page); a preview that goes aborts its own. */
export const DEFAULT_CONTROL_MAX_IN_FLIGHT = 16;
export const DEFAULT_TERMINAL_MAX_IN_FLIGHT = 64;
export const DEFAULT_POLL_MAX_IN_FLIGHT = 2;

/** How an operation ended: `ok` with its result, or refused by the Hub
 * (`ok: false`, `error` its code). */
export interface MobileWireReply {
  readonly v: typeof MOBILE_OP_SET_VERSION;
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export type MobileWireEvent = MobileOpEvent;

export type ActionOutcomeState = 'queued' | 'in_flight' | 'acked' | 'failed' | 'uncertain';

export interface TrackedAction {
  readonly id: string;
  readonly op: MobileAllowedOp;
  readonly category: MobileMutatingCategory | null;
  readonly targetId: string;
  readonly summary: string;
  readonly params: Record<string, unknown>;
  readonly createdAt: number;
  state: ActionOutcomeState;
  sentAt?: number;
  settledAt?: number;
  error?: string;
}

export interface MobileInvokeMeta {
  readonly targetId?: string;
  readonly summary?: string;
  readonly signal?: AbortSignal;
}

export interface MobileOpHandle {
  readonly action: TrackedAction;
  readonly promise: Promise<MobileWireReply>;
}

export interface MobileOpsClientOptions {
  readonly controlQueueMaxItems?: number;
  readonly controlQueueMaxBytes?: number;
  readonly controlOverflowPolicy?: QueueOverflowPolicy;
  readonly terminalQueueMaxItems?: number;
  readonly terminalQueueMaxBytes?: number;
  readonly terminalOverflowPolicy?: QueueOverflowPolicy;
  readonly controlMaxInFlight?: number;
  readonly terminalMaxInFlight?: number;
  readonly pollMaxInFlight?: number;
  readonly now?: () => number;
  readonly initialUncertain?: readonly UncertainActionRecord[];
  readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  readonly onEvent?: (event: MobileWireEvent) => void;
}

interface OutboundEntry {
  readonly action: TrackedAction;
  readonly queue: MobileQueueKind;
  readonly resolve: (reply: MobileWireReply) => void;
  readonly reject: (err: Error) => void;
  /** Ends a read the caller no longer waits for. */
  readonly signal?: AbortSignal;
}

/** An operation its caller aborted (its AbortSignal): it left its queue,
 * or the link was told to end it. */
export class MobileOpAbortedError extends Error {
  readonly code = 'aborted' as const;
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

export class MobileActionUncertainError extends Error {
  readonly code = 'action_outcome_uncertain' as const;
  readonly actionId: string;
  readonly category: MobileMutatingCategory;

  constructor(actionId: string, category: MobileMutatingCategory) {
    super(`Action ${actionId} (${category}) disconnected with unknown outcome; will not be auto-resent`);
    this.name = 'MobileActionUncertainError';
    this.actionId = actionId;
    this.category = category;
  }
}

export class MobileOpsClient {
  private readonly controlQueue: BoundedQueue<OutboundEntry>;
  private readonly terminalQueue: BoundedQueue<OutboundEntry>;
  private readonly pollQueue: BoundedQueue<OutboundEntry>;
  private readonly maxInFlight: Readonly<Record<MobileQueueKind, number>>;
  private readonly now: () => number;
  private readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  private readonly onEvent?: (event: MobileWireEvent) => void;

  private link: MobileOpLink | null = null;
  private seq = 0;
  private readonly eventFns = new Set<(event: MobileWireEvent) => void>();
  private readonly connectionFns = new Set<(up: boolean) => void>();

  private readonly inFlight = new Map<string, OutboundEntry>();
  private readonly uncertain = new Map<string, UncertainActionRecord>();
  private readonly uncertainMeta = new Map<string, { readonly op: MobileAllowedOp }>();
  /** Counts the sets replaced (another Hub's): an Undo of an earlier set puts nothing back. */
  private uncertainGeneration = 0;

  constructor(opts?: MobileOpsClientOptions) {
    this.now = opts?.now ?? (() => Date.now());
    this.onUncertainChange = opts?.onUncertainChange;
    this.onEvent = opts?.onEvent;
    this.maxInFlight = {
      control: Math.max(1, opts?.controlMaxInFlight ?? DEFAULT_CONTROL_MAX_IN_FLIGHT),
      terminal: Math.max(1, opts?.terminalMaxInFlight ?? DEFAULT_TERMINAL_MAX_IN_FLIGHT),
      poll: Math.max(1, opts?.pollMaxInFlight ?? DEFAULT_POLL_MAX_IN_FLIGHT),
    };

    this.controlQueue = new BoundedQueue<OutboundEntry>({
      name: 'control',
      maxItems: opts?.controlQueueMaxItems ?? DEFAULT_CONTROL_QUEUE_MAX_ITEMS,
      maxBytes: opts?.controlQueueMaxBytes ?? DEFAULT_CONTROL_QUEUE_MAX_BYTES,
      overflowPolicy: opts?.controlOverflowPolicy ?? 'reject',
    });

    this.terminalQueue = new BoundedQueue<OutboundEntry>({
      name: 'terminal',
      maxItems: opts?.terminalQueueMaxItems ?? DEFAULT_TERMINAL_QUEUE_MAX_ITEMS,
      maxBytes: opts?.terminalQueueMaxBytes ?? DEFAULT_TERMINAL_QUEUE_MAX_BYTES,
      overflowPolicy: opts?.terminalOverflowPolicy ?? 'reject',
    });

    this.pollQueue = new BoundedQueue<OutboundEntry>({
      name: 'poll',
      maxItems: DEFAULT_POLL_QUEUE_MAX_ITEMS,
      maxBytes: DEFAULT_POLL_QUEUE_MAX_BYTES,
      overflowPolicy: 'reject',
    });

    if (opts?.initialUncertain) {
      for (const item of opts.initialUncertain) {
        this.uncertain.set(item.id, item);
        this.uncertainMeta.set(item.id, { op: inferUncertainOp(item) });
      }
    }
  }

  get connected(): boolean {
    return this.link !== null;
  }

  /** Calls fn with every event of the Hub after the constructor's onEvent;
   * returns the stop. */
  onEvents(fn: (event: MobileWireEvent) => void): () => void {
    this.eventFns.add(fn);
    return () => void this.eventFns.delete(fn);
  }

  /** Calls fn when a session's link is attached (true) or ends (false),
   * before what was in flight on it fails; returns the stop. */
  onConnection(fn: (up: boolean) => void): () => void {
    this.connectionFns.add(fn);
    return () => void this.connectionFns.delete(fn);
  }

  get controlQueueStats(): BoundedQueueStats {
    return this.controlQueue.stats();
  }

  get terminalQueueStats(): BoundedQueueStats {
    return this.terminalQueue.stats();
  }

  get pollQueueStats(): BoundedQueueStats {
    return this.pollQueue.stats();
  }

  /** The operations of a queue the link carries now. */
  inFlightOf(kind: MobileQueueKind): number {
    let n = 0;
    for (const e of this.inFlight.values()) if (e.queue === kind) n++;
    return n;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Returns all unknown-outcome mutating actions waiting for explicit user resolution. */
  getUncertainActions(): UncertainActionRecord[] {
    return [...this.uncertain.values()].sort((a, b) => a.sentAt - b.sentAt);
  }

  /**
   * Synchronously replaces the quarantined uncertain-action map when switching
   * `(accountId, hubId)` namespaces or hydrating persisted session state from IndexedDB.
   * Does NOT emit `onUncertainChange` so switching namespaces never writes stale
   * records across `(accountId, hubId)` boundaries.
   */
  replaceUncertainActions(items: readonly UncertainActionRecord[]): void {
    this.uncertainGeneration++;
    this.uncertain.clear();
    this.uncertainMeta.clear();
    for (const item of items) {
      this.uncertain.set(item.id, item);
      this.uncertainMeta.set(item.id, { op: inferUncertainOp(item) });
    }
  }

  /**
   * Attaches the link of a live session to a Hub.
   * NEVER resends any `uncertain` actions from a prior disconnected session!
   */
  attachLink(link: MobileOpLink): void {
    if (this.link === link) return;
    if (this.link) {
      this.handleDisconnect('replaced_link');
    }

    this.link = link;
    link.onEvent((ev) => {
      if (this.link !== link) return;
      this.onEvent?.(ev);
      for (const fn of [...this.eventFns]) fn(ev);
    });
    link.onClose((reason) => {
      if (this.link === link) {
        this.handleDisconnect(reason);
      }
    });

    // Only actions queued while connecting can flush; uncertain actions are
    // strictly quarantined and NEVER flushed automatically.
    this.flushQueues();
    for (const fn of [...this.connectionFns]) fn(true);
  }

  /** Detaches the current link and triggers reconnect-safety quarantine for in-flight mutating ops. */
  detachLink(reason = 'disconnected'): void {
    const prev = this.link;
    this.handleDisconnect(reason);
    prev?.close(reason);
  }

  /**
   * Drains every still-queued operation (control, terminal and poll) as failed
   * without quarantining it into `uncertain` — used when switching hubs so
   * ops enqueued while disconnected for the previous hub can never flush onto
   * the next hub.
   */
  dropQueued(reason = 'hub_changed'): void {
    const settledAt = this.now();
    for (const queue of [this.controlQueue, this.terminalQueue, this.pollQueue]) {
      for (const entry of queue.drainAll()) {
        entry.action.state = 'failed';
        entry.action.error = reason;
        entry.action.settledAt = settledAt;
        entry.reject(new Error(`Dropped queued op (${reason})`));
      }
    }
  }

  /**
   * Strongly-typed entrypoint for permitted mobile v1 operations declared in
   * `MOBILE_OP_TABLE`. Rejects unknown/disallowed ops at compile time and at runtime.
   */
  call<K extends EmptyParamOp>(op: K, params?: MobileOpParams[K], meta?: MobileInvokeMeta): MobileOpHandle;
  call<K extends Exclude<MobileAllowedOp, EmptyParamOp>>(op: K, params: MobileOpParams[K], meta?: MobileInvokeMeta): MobileOpHandle;
  call(op: MobileAllowedOp, params: Record<string, unknown> = {}, meta?: MobileInvokeMeta): MobileOpHandle {
    return this.invoke(op, params, meta);
  }

  /**
   * Executes a mobile operation through the strict v1 allowlist and bounded queues.
   * Rejects immediately with `MobileOpForbiddenError` for any disallowed op (files, vault,
   * VS Code, GUI, generic HTTP forwarding, etc.).
   */
  invoke<K extends MobileAllowedOp>(op: K, params: MobileOpParams[K], meta?: MobileInvokeMeta): MobileOpHandle;
  invoke(rawOp: string, params?: Record<string, unknown>, meta?: MobileInvokeMeta): MobileOpHandle;
  invoke(rawOp: string, params: Record<string, unknown> = {}, meta?: MobileInvokeMeta): MobileOpHandle {
    const op = assertAllowedMobileOp(rawOp);
    const spec = MOBILE_OP_TABLE[op];
    const signal = meta?.signal;
    const category = mutatingCategoryOf(op);
    const id = `mop_${++this.seq}_${this.now()}`;
    const createdAt = this.now();
    // What the operation weighs in its queue: its parameters as JSON.
    const size = op.length + JSON.stringify(params).length;

    const targetFromSpec = spec.targetKey !== undefined ? params[spec.targetKey] : undefined;
    const action: TrackedAction = {
      id,
      op,
      category,
      targetId:
        meta?.targetId ??
        (targetFromSpec !== undefined
          ? String(targetFromSpec)
          : String(params.chatId ?? params.terminal ?? params.approvalId ?? params.questionId ?? '')),
      summary: meta?.summary ?? (spec.summary ? spec.summary(params) : op),
      params: { ...params },
      createdAt,
      state: 'queued',
    };

    let resolveFn!: (reply: MobileWireReply) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<MobileWireReply>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const queueKind = queueKindOf(op);
    const entry: OutboundEntry = {
      action,
      queue: queueKind,
      resolve: resolveFn,
      reject: rejectFn,
      ...(signal ? { signal } : {}),
    };

    if (signal?.aborted) {
      action.state = 'failed';
      action.error = 'aborted';
      rejectFn(new MobileOpAbortedError());
      return { action, promise };
    }
    const queue = this.queueOf(queueKind);
    const { dropped } = queue.enqueue(entry, size);
    for (const d of dropped) {
      d.action.state = 'failed';
      d.action.error = 'dropped_queue_overflow';
      d.reject(new Error(`Dropped queued op ${d.action.id} due to queue overflow`));
    }
    signal?.addEventListener('abort', () => this.abort(entry), { once: true });

    this.flushQueues();
    return { action, promise };
  }

  /** Ends an operation its caller aborted: out of its queue, or off the
   * link (which tells the Hub to end it), its place given to the next. */
  private abort(entry: OutboundEntry): void {
    const { action } = entry;
    if (action.state === 'queued') {
      if (!this.queueOf(entry.queue).remove(entry)) return;
    } else if (action.state === 'in_flight') {
      if (this.inFlight.get(action.id) !== entry) return;
      this.inFlight.delete(action.id);
    } else return;
    action.state = 'failed';
    action.error = 'aborted';
    action.settledAt = this.now();
    entry.reject(new MobileOpAbortedError());
    this.flushQueues();
  }

  private queueOf(kind: MobileQueueKind): BoundedQueue<OutboundEntry> {
    return kind === 'terminal' ? this.terminalQueue : kind === 'poll' ? this.pollQueue : this.controlQueue;
  }

  // ---- Explicit user resolution for uncertain actions after reconnect ----

  /** User explicitly acknowledges/discards an uncertain action (e.g. after inspecting Hub state). */
  dismissUncertainAction(actionId: string): boolean {
    const existed = this.uncertain.delete(actionId);
    this.uncertainMeta.delete(actionId);
    if (existed) this.emitUncertain();
    return existed;
  }

  /**
   * The user puts actions aside at once (having checked the Hub's state);
   * returns what puts them back, as they were and still never sent by
   * themselves (their Undo). After the set was replaced (another Hub's) it
   * puts nothing back.
   */
  putAsideUncertainActions(ids: readonly string[]): () => void {
    const generation = this.uncertainGeneration;
    const taken: Array<{ readonly rec: UncertainActionRecord; readonly meta: { readonly op: MobileAllowedOp } | undefined }> = [];
    for (const id of ids) {
      const rec = this.uncertain.get(id);
      if (!rec) continue;
      taken.push({ rec, meta: this.uncertainMeta.get(id) });
      this.uncertain.delete(id);
      this.uncertainMeta.delete(id);
    }
    if (taken.length > 0) this.emitUncertain();
    return () => {
      if (generation !== this.uncertainGeneration) return;
      let changed = false;
      for (const { rec, meta } of taken) {
        if (this.uncertain.has(rec.id)) continue;
        this.uncertain.set(rec.id, rec);
        this.uncertainMeta.set(rec.id, meta ?? { op: inferUncertainOp(rec) });
        changed = true;
      }
      if (changed) this.emitUncertain();
    };
  }

  /**
   * User explicitly chooses to resend an uncertain action AFTER inspecting the reconnected state.
   * Removes the uncertain entry and issues a brand-new invocation with a new ID.
   */
  explicitlyResendUncertainAction(actionId: string): MobileOpHandle {
    const rec = this.uncertain.get(actionId);
    if (!rec) {
      throw new Error(`Uncertain action ${actionId} not found`);
    }
    const meta = this.uncertainMeta.get(actionId);
    const op = meta ? meta.op : inferUncertainOp(rec);

    this.uncertain.delete(actionId);
    this.uncertainMeta.delete(actionId);
    this.emitUncertain();

    return this.invoke(op, { ...rec.payload }, { targetId: rec.targetId, summary: rec.summary });
  }

  // ---- Internal dispatch & disconnect safety ----

  private flushQueues(): void {
    // Control commands (inbox/chat/approvals) take priority over terminal input bursts.
    this.flushQueue('control', this.controlQueue);
    this.flushQueue('terminal', this.terminalQueue);
    this.flushQueue('poll', this.pollQueue);
  }

  private flushQueue(kind: MobileQueueKind, queue: BoundedQueue<OutboundEntry>): void {
    let inFlight = 0;
    for (const e of this.inFlight.values()) if (e.queue === kind) inFlight++;
    while (this.link && inFlight < this.maxInFlight[kind]) {
      const next = queue.dequeue();
      if (!next) break;
      inFlight++;
      this.dispatch(this.link, next);
    }
  }

  private dispatch(link: MobileOpLink, entry: OutboundEntry): void {
    const { action } = entry;
    action.state = 'in_flight';
    action.sentAt = this.now();
    this.inFlight.set(action.id, entry);

    const settled = (): boolean => {
      // A disconnect meanwhile quarantined or failed it already.
      if (this.inFlight.get(action.id) !== entry) return false;
      this.inFlight.delete(action.id);
      action.settledAt = this.now();
      return true;
    };
    link.execute(action.op, action.params, entry.signal).then(
      (result) => {
        if (!settled()) return;
        action.state = 'acked';
        entry.resolve({ v: MOBILE_OP_SET_VERSION, id: action.id, ok: true, ...(result !== undefined ? { result } : {}) });
        this.flushQueues();
      },
      (err: unknown) => {
        if (!settled()) return;
        if (err instanceof HubOpError) {
          // The Hub refused it: it was not carried out.
          action.state = 'failed';
          action.error = err.code;
          entry.resolve({ v: MOBILE_OP_SET_VERSION, id: action.id, ok: false, error: err.code });
        } else if (action.category !== null) {
          // Its outcome is unknown: quarantined, never resent automatically.
          this.quarantine(entry, action.sentAt ?? action.createdAt, action.settledAt ?? this.now());
          this.emitUncertain();
        } else {
          action.state = 'failed';
          action.error = err instanceof Error ? err.message : String(err);
          entry.reject(err instanceof Error ? err : new Error(String(err)));
        }
        this.flushQueues();
      },
    );
  }

  /** Moves a mutating action whose outcome is unknown into `uncertain`. */
  private quarantine(entry: OutboundEntry, sentAt: number, disconnectedAt: number): void {
    const { action } = entry;
    const cat = action.category!;
    action.state = 'uncertain';
    action.settledAt = disconnectedAt;
    this.uncertain.set(action.id, {
      id: action.id,
      kind: cat,
      targetId: action.targetId,
      summary: action.summary,
      payload: {
        ...action.params,
        ...(action.op === 'chat.approve' || action.op === 'chat.deny' ? { decision: action.op === 'chat.deny' ? 'deny' : 'approve' } : {}),
      },
      sentAt,
      disconnectedAt,
    });
    this.uncertainMeta.set(action.id, { op: action.op });
    entry.reject(new MobileActionUncertainError(action.id, cat));
  }

  private handleDisconnect(reason: string): void {
    const had = this.link !== null;
    this.link = null;
    if (had) for (const fn of [...this.connectionFns]) fn(false);
    const disconnectedAt = this.now();
    let uncertainChanged = false;

    // 1. Every in-flight mutating action (approval, chat submit, terminal input) has an
    //    UNKNOWN outcome on the Hub -> transition to `uncertain` and NEVER auto-resend!
    const inFlight = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const entry of inFlight) {
      if (entry.action.category !== null) {
        this.quarantine(entry, entry.action.sentAt ?? entry.action.createdAt, disconnectedAt);
        uncertainChanged = true;
      } else {
        entry.action.state = 'failed';
        entry.action.error = reason;
        entry.reject(new Error(`Disconnected before reply (${reason})`));
      }
    }

    // 2. Also purge any still-queued mutating actions so reconnecting NEVER fires stale
    //    approvals, chat submits, or terminal inputs automatically!
    for (const queue of [this.controlQueue, this.terminalQueue, this.pollQueue]) {
      for (const entry of queue.drainAll()) {
        if (entry.action.category !== null) {
          this.quarantine(entry, entry.action.createdAt, disconnectedAt);
          uncertainChanged = true;
        } else {
          entry.action.state = 'failed';
          entry.action.error = reason;
          entry.reject(new Error(`Disconnected while queued (${reason})`));
        }
      }
    }

    if (uncertainChanged) {
      this.emitUncertain();
    }
  }

  private emitUncertain(): void {
    this.onUncertainChange?.(this.getUncertainActions());
  }
}
