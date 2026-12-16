// @state mobile-actions | Connected hub and action id | disconnect or hub change | isolate uncertain actions for user review | explicit dismissal or confirmed outcome only | Hub acknowledgements and local user intent
// @state-input mobile-sessions | Loading and reserving reviews requires the current pairing and stored row
// Queue admission and execution are separate. A write that left this phone
// can only be resolved by a Hub receipt or explicit review. Reconnecting
// never replays it. Operation metadata comes from ./table.ts.

import { utf8Length } from '@workspace/client-core/bytes';
import type { UncertainActionRecord } from '../storage/idb.ts';
import { PromptReceipts } from './promptReceipts.ts';
import { HubOpError, type MobileOpEvent, type MobileOpLink } from './hubTypes.ts';
import { BoundedQueue, BoundedQueueFullError, type BoundedQueueStats, type QueueOverflowPolicy } from './queues.ts';
import {
  MOBILE_OP_SET_VERSION,
  MOBILE_OP_TABLE,
  isMobileOp,
  queueKindOf,
  inferUncertainOp,
  terminalPayload,
  type EmptyParamOp,
  type MobileOpName,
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

type ActionStatus =
  | { state: 'queued'; sentAt?: never; settledAt?: never; error?: never }
  | { state: 'in_flight'; sentAt: number; settledAt?: never; error?: never }
  | { state: 'acked'; sentAt: number; settledAt: number; error?: never }
  | { state: 'uncertain'; category: MobileMutatingCategory; sentAt: number; settledAt: number; error?: never }
  | { state: 'failed'; sentAt?: number; settledAt: number; error: string };

export type ActionOutcomeState = ActionStatus['state'];
export type TrackedAction = Readonly<ActionStatus> & {
  readonly id: string;
  readonly op: MobileOpName;
  readonly category: MobileMutatingCategory | null;
  readonly targetId: string;
  readonly summary: string;
  readonly params: Record<string, unknown>;
  readonly createdAt: number;
};

// Keep the handle's action object live for callers that retained it. A
// transition only adds timestamps and a final failure may also add a code.
function advance(action: TrackedAction, next: Exclude<ActionStatus, { state: 'queued' }>) {
  Object.assign(action, next);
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

interface ReviewReservation {
  readonly markerId: string;
  restore(): Promise<boolean>;
  settle(successor?: string): Promise<boolean>;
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
  readonly onReviewStorageError?: () => void;
  readonly reserveReview?: (item: UncertainActionRecord) => Promise<ReviewReservation | undefined>;
  readonly persistReviews?: (
    items: readonly UncertainActionRecord[],
    previous: readonly UncertainActionRecord[],
  ) => Promise<ReadonlySet<string>>;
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

// One visit to a pairing owns its reads, writes, receipts and Undo actions.
// A previous visit's pending storage operation must not block the next one.
type ReviewRead = { kind: 'hydrate'; touched: Set<string> } | { kind: 'refresh' };
function reviewScope(items: readonly UncertainActionRecord[] = []) {
  return {
    rows: new Map(items.map((item) => [item.id, item])),
    published: items,
    retryMarkers: new Set<string>(),
    receipts: new PromptReceipts(),
    read: undefined as ReviewRead | undefined,
    writing: 0,
    storageFailed: false,
  };
}

export class MobileOpsClient {
  private readonly controlQueue: BoundedQueue<OutboundEntry>;
  private readonly terminalQueue: BoundedQueue<OutboundEntry>;
  private readonly pollQueue: BoundedQueue<OutboundEntry>;
  private readonly maxInFlight: Readonly<Record<MobileQueueKind, number>>;
  private readonly now: () => number;
  private readonly onReviewStorageError?: () => void;
  private reviews = reviewScope();
  private readonly reserveReview?: MobileOpsClientOptions['reserveReview'];
  private readonly persistReviews?: MobileOpsClientOptions['persistReviews'];
  private readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  private readonly onEvent?: (event: MobileWireEvent) => void;

  private link: MobileOpLink | null = null;
  private linkId = Symbol();

  /** A batch, clipboard read or Undo must never continue onto a replacement
   * connection, even if the client has already reconnected by the next tick. */
  get connectionId(): symbol | null {
    return this.link ? this.linkId : null;
  }
  /** Stays stable during a disconnection so a view can keep its last
   * result and explain a lost reply. Never use it to authorize a send. */
  get lastConnectionId(): symbol {
    return this.linkId;
  }
  readonly pageId = crypto.randomUUID();
  private seq = 0;
  private readonly eventFns = new Set<(event: MobileWireEvent) => void>();
  private readonly connectionFns = new Set<(up: boolean) => void>();

  private readonly inFlight = new Map<string, OutboundEntry>();
  constructor(opts?: MobileOpsClientOptions) {
    this.now = opts?.now ?? (() => Date.now());
    this.onUncertainChange = opts?.onUncertainChange;
    this.persistReviews = opts?.persistReviews;
    this.reserveReview = opts?.reserveReview;
    this.onReviewStorageError = opts?.onReviewStorageError;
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

    if (opts?.initialUncertain) this.replaceUncertainActions(opts.initialUncertain);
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

  /** A lost link's operations settle before disconnect listeners can attach another. */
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
    return [...this.reviews.rows.values()].sort((a, b) => a.sentAt - b.sentAt);
  }

  /**
   * Synchronously replaces the quarantined uncertain-action map when switching
   * `(accountId, hubId)` namespaces or hydrating persisted session state from IndexedDB.
   * Does NOT emit `onUncertainChange` so switching namespaces never writes stale
   * records across `(accountId, hubId)` boundaries.
   */
  replaceUncertainActions(items: readonly UncertainActionRecord[]): void {
    this.reviews = reviewScope(items);
  }

  /** Merge a delayed read only into the namespace that began it. Locally
   * submitted or dismissed rows take precedence over that earlier snapshot. */
  beginReviewLoad() {
    const owner = this.reviews;
    const request: ReviewRead = { kind: 'hydrate', touched: new Set(owner.rows.keys()) };
    owner.read = request;
    return (items: readonly UncertainActionRecord[]) => {
      if (this.reviews !== owner || owner.read !== request) return;
      owner.read = undefined;
      for (const item of items) if (!request.touched.has(item.id)) owner.rows.set(item.id, item);
      owner.published = this.getUncertainActions();
      this.reconcileReceipts();
      return owner.published;
    };
  }

  /** Reconcile on return from another page. A load cannot overtake a
   * local edit, a newer load or a namespace change. Matching terminal
   * markers must keep this page's in-memory input for explicit review. */
  async refreshReviews(read: () => Promise<readonly UncertainActionRecord[]>) {
    const owner = this.reviews;
    if (owner.read?.kind === 'hydrate' || owner.writing || owner.storageFailed) return;
    const request: ReviewRead = { kind: 'refresh' };
    owner.read = request;
    // A retry already shown as sending here leaves a crash marker for other
    // pages. The read may return that marker after its receipt has arrived.
    const ownMarkers = new Set(owner.retryMarkers);
    const current = () => this.reviews === owner && owner.read === request;
    let items: readonly UncertainActionRecord[];
    try {
      items = await read();
      if (!current()) return;
    } catch {
      if (current()) this.onReviewStorageError?.();
      return;
    } finally {
      if (owner.read === request) owner.read = undefined;
    }
    const incoming = new Set(items.map((item) => item.id));
    for (const id of owner.rows.keys()) if (!incoming.has(id)) owner.rows.delete(id);
    for (const item of items) {
      if (ownMarkers.has(item.id)) continue;
      const local = owner.rows.get(item.id);
      if (
        local &&
        local.reviewOnly === item.reviewOnly &&
        local.kind === item.kind &&
        local.sentAt === item.sentAt &&
        local.targetId === item.targetId
      )
        continue;
      owner.rows.set(item.id, item);
    }
    owner.published = this.getUncertainActions();
    if (!this.reconcileReceipts()) this.onUncertainChange?.(owner.published);
  }

  private reconcileReceipts() {
    let changed = false;
    for (const [id, item] of this.reviews.rows) {
      if (!this.reviews.receipts.resolves(item)) continue;
      this.reviews.rows.delete(id);
      changed = true;
    }
    if (changed) this.emitUncertain();
    return changed;
  }

  /**
   * Attaches the link of a live session to a Hub.
   * NEVER resends any `uncertain` actions from a prior disconnected session!
   */
  attachLink(link: MobileOpLink): void {
    if (this.link === link) return;
    if (this.link) {
      const previous = this.linkId;
      this.handleDisconnect('replaced_link');
      // A disconnect listener may have installed a newer link already.
      if (this.linkId !== previous) {
        if (this.link !== link) link.close('replaced_link');
        return;
      }
    }

    const generation = (this.linkId = Symbol());
    this.link = link;
    link.onEvent((ev) => {
      if (this.link !== link || this.linkId !== generation) return;
      if (this.reviews.receipts.observe(ev)) this.reconcileReceipts();
      for (const fn of [this.onEvent, ...this.eventFns]) {
        if (this.link !== link || this.linkId !== generation) break;
        try {
          fn?.(ev);
        } catch {
          console.warn('Mobile event listener failed');
        }
      }
    });
    link.onClose((reason) => {
      if (this.link === link && this.linkId === generation) {
        this.handleDisconnect(reason);
      }
    });

    // Only actions queued while connecting can flush; uncertain actions are
    // strictly quarantined and NEVER flushed automatically.
    this.flushQueues();
    if (!this.retiring && this.link === link && this.linkId === generation) this.notifyConnection(true);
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
        this.reject(entry, reason, new Error(`Dropped queued op (${reason})`), settledAt);
      }
    }
  }

  /**
   * Strongly-typed entrypoint for permitted mobile v1 operations declared in
   * `MOBILE_OP_TABLE`. Rejects unknown operations at compile time and at runtime.
   */
  call<K extends EmptyParamOp>(op: K, params?: MobileOpParams[K], meta?: MobileInvokeMeta): MobileOpHandle;
  call<K extends Exclude<MobileOpName, EmptyParamOp>>(op: K, params: MobileOpParams[K], meta?: MobileInvokeMeta): MobileOpHandle;
  call(op: MobileOpName, params: Record<string, unknown> = {}, meta?: MobileInvokeMeta): MobileOpHandle {
    return this.invoke(op, params, meta);
  }

  invoke<K extends MobileOpName>(op: K, params: MobileOpParams[K], meta?: MobileInvokeMeta): MobileOpHandle;
  invoke(rawOp: string, params?: Record<string, unknown>, meta?: MobileInvokeMeta): MobileOpHandle;
  invoke(rawOp: string, params: Record<string, unknown> = {}, meta?: MobileInvokeMeta): MobileOpHandle {
    const op = rawOp.trim();
    if (!isMobileOp(op)) throw new HubOpError('unsupported_operation');
    const spec = MOBILE_OP_TABLE[op];
    const signal = meta?.signal;
    const category = spec.mutating ?? null;
    let id: string;
    do id = `mop_${this.pageId}_${++this.seq}`;
    while (this.reviews.rows.has(id));
    // The command channel creates its own transient ID. Give every prompt
    // a stable ID before dispatch, including side chats without a composer.
    if (op === 'chat.send' && params.clientId === undefined) params = { ...params, clientId: id };
    const createdAt = this.now();
    // Bound the UTF-8 bytes held by the queue, before transport framing.
    const size = utf8Length(op) + utf8Length(JSON.stringify(params));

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
    const abort = () => this.abort(entry);
    const entry: OutboundEntry = {
      action,
      queue: queueKind,
      resolve(reply) {
        signal?.removeEventListener('abort', abort);
        resolveFn(reply);
      },
      reject(error) {
        signal?.removeEventListener('abort', abort);
        rejectFn(error);
      },
      ...(signal ? { signal } : {}),
    };

    if (signal?.aborted) {
      this.reject(entry, 'aborted', new MobileOpAbortedError(), createdAt);
      return { action, promise };
    }
    const queue = this.queueOf(queueKind);
    const { dropped } = queue.enqueue(entry, size);
    for (const d of dropped) this.reject(d, 'dropped_queue_overflow', new Error(`Dropped queued op ${d.action.id} due to queue overflow`));
    signal?.addEventListener('abort', abort, { once: true });

    this.flushQueues();
    return { action, promise };
  }

  /** Ends an operation its caller aborted: out of its queue, or off the
   * link (which tells the Hub to end it), its place given to the next. */
  private abort(entry: OutboundEntry): void {
    const error = new MobileOpAbortedError();
    if (entry.action.state === 'queued') {
      if (!this.queueOf(entry.queue).remove(entry)) return;
      this.reject(entry, error.code, error);
    } else if (entry.action.state === 'in_flight') {
      if (this.interrupt(entry, error.code, error)) this.emitUncertain();
    } else return;
    this.flushQueues();
  }

  private reject(entry: OutboundEntry, code: string, error: Error, settledAt = this.now()) {
    advance(entry.action, { state: 'failed', error: code, settledAt });
    entry.reject(error);
  }

  private queueOf(kind: MobileQueueKind): BoundedQueue<OutboundEntry> {
    return kind === 'terminal' ? this.terminalQueue : kind === 'poll' ? this.pollQueue : this.controlQueue;
  }

  // ---- Explicit user resolution for uncertain actions after reconnect ----

  /** User explicitly acknowledges/discards an uncertain action (e.g. after inspecting Hub state). */
  dismissUncertainAction(actionId: string): boolean {
    const existed = this.reviews.rows.delete(actionId);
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
    const owner = this.reviews;
    const taken: UncertainActionRecord[] = [];
    for (const id of ids) {
      const rec = owner.rows.get(id);
      if (!rec) continue;
      taken.push(rec);
      owner.rows.delete(id);
    }
    const receipt = taken.length ? this.emitUncertain() : undefined;
    let used = false;
    const restore = (removed?: ReadonlySet<string>) => {
      if (used) return;
      used = true;
      if (owner !== this.reviews) return;
      let changed = false;
      for (const rec of taken) {
        if ((removed && !removed.has(rec.id)) || owner.rows.has(rec.id) || owner.receipts.resolves(rec)) continue;
        owner.rows.set(rec.id, rec);
        changed = true;
      }
      if (changed) this.emitUncertain();
    };
    return () => (receipt ? receipt.then(restore) : restore());
  }

  /**
   * User explicitly chooses to resend an uncertain action AFTER inspecting the reconnected state.
   * Removes the uncertain entry and issues a brand-new invocation with a new ID.
   */
  async explicitlyResendUncertainAction(
    actionId: string,
    connection = this.connectionId,
    reviewed = this.reviews.rows.get(actionId),
  ): Promise<MobileOpHandle> {
    const owner = this.reviews;
    const current = () =>
      !!connection && this.connectionId === connection && this.reviews === owner && owner.rows.get(actionId) === reviewed;
    const stale = () => Object.assign(new Error('review_changed'), { code: 'review_changed' });
    const op = reviewed && inferUncertainOp(reviewed);
    if (!reviewed || !op || !current()) throw stale();
    let reservation: ReviewReservation | undefined;
    let handle: MobileOpHandle;
    if (owner.read?.kind === 'refresh') owner.read = undefined;
    owner.writing++;
    try {
      reservation = await this.reserveReview?.(reviewed);
      if (this.reserveReview && !reservation) throw stale();
      if (!current()) throw stale();
      // A confirmed retry must leave on the link the person reviewed.
      const lane = queueKindOf(op);
      const queue = this.queueOf(lane);
      if (this.inFlightOf(lane) >= this.maxInFlight[lane] || queue.size) throw new BoundedQueueFullError(lane, queue.stats());
      handle = this.invoke(op, { ...reviewed.payload }, { targetId: reviewed.targetId, summary: reviewed.summary });
    } catch (error) {
      if (reservation) {
        const dismissed = owner === this.reviews && !owner.rows.has(actionId);
        const finish = dismissed || owner.receipts.resolves(reviewed) ? reservation.settle() : reservation.restore();
        await finish.catch(() => false);
      }
      throw error;
    } finally {
      owner.writing--;
    }
    if (reservation) {
      const held = reservation;
      owner.retryMarkers.add(held.markerId);
      if (owner.read?.kind === 'hydrate') owner.read.touched.add(held.markerId);
      // Preserve the non-replayable marker through a crash or failed
      // quarantine write. A lost reply needs its own durable review first.
      void handle.promise
        .then(
          () => held.settle(),
          () => held.settle(handle.action.id),
        )
        .finally(() => owner.retryMarkers.delete(held.markerId))
        .catch(() => {});
    }
    if (owner === this.reviews && owner.rows.delete(actionId)) this.emitUncertain();
    return handle;
  }

  // ---- Internal dispatch & disconnect safety ----

  private flushQueues(): void {
    // Control commands (inbox/chat/approvals) take priority over terminal input bursts.
    this.flushQueue('control', this.controlQueue);
    this.flushQueue('terminal', this.terminalQueue);
    this.flushQueue('poll', this.pollQueue);
  }

  private flushQueue(kind: MobileQueueKind, queue: BoundedQueue<OutboundEntry>): void {
    let inFlight = this.inFlightOf(kind);
    while (this.link && inFlight < this.maxInFlight[kind]) {
      const next = queue.dequeue();
      if (!next) break;
      inFlight++;
      this.dispatch(this.link, next);
    }
  }

  private dispatch(link: MobileOpLink, entry: OutboundEntry): void {
    const { action } = entry;
    advance(action, { state: 'in_flight', sentAt: this.now() });
    this.inFlight.set(action.id, entry);

    link.execute(action.op, action.params, entry.signal).then(
      (result) => {
        if (action.state !== 'in_flight' || !this.inFlight.delete(action.id)) return;
        advance(action, { state: 'acked', sentAt: action.sentAt, settledAt: this.now() });
        if (this.reviews.receipts.acknowledged(action.op, action.params, result)) this.reconcileReceipts();
        entry.resolve({ v: MOBILE_OP_SET_VERSION, id: action.id, ok: true, ...(result !== undefined ? { result } : {}) });
        this.flushQueues();
      },
      (err: unknown) => {
        if (this.inFlight.get(action.id) !== entry) return;
        if (err instanceof HubOpError) {
          // A refusal is a known outcome even for a write.
          this.inFlight.delete(action.id);
          advance(action, { state: 'failed', error: err.code, settledAt: this.now() });
          entry.resolve({ v: MOBILE_OP_SET_VERSION, id: action.id, ok: false, error: err.code });
        } else {
          const error = err instanceof Error ? err : new Error(String(err));
          if (this.interrupt(entry, error.message, error)) this.emitUncertain();
        }
        this.flushQueues();
      },
    );
  }

  /** Loss of a reply, abort and disconnect have identical evidence. A
   * receipt proves acceptance. Only a dispatched write without one enters
   * review. The caller publishes once after all affected entries settle. */
  private interrupt(entry: OutboundEntry, code: string, error?: Error, settledAt = this.now()): boolean {
    const { action } = entry;
    if (action.state !== 'in_flight' || !this.inFlight.delete(action.id)) return false;
    const { sentAt, category } = action;
    if (category === null) {
      this.reject(entry, code, error ?? new Error(`Disconnected before reply (${code})`), settledAt);
      return false;
    }
    if (action.op === 'chat.send' && this.reviews.receipts.has(action.params)) {
      advance(action, { state: 'acked', sentAt, settledAt });
      entry.resolve({ v: MOBILE_OP_SET_VERSION, id: action.id, ok: true });
      return false;
    }
    advance(action, { state: 'uncertain', category, sentAt, settledAt });
    this.reviews.rows.set(action.id, {
      id: action.id,
      kind: category,
      targetId: action.targetId,
      summary: action.summary,
      payload: {
        ...action.params,
        ...(action.op === 'chat.approve' || action.op === 'chat.deny' ? { decision: action.op === 'chat.deny' ? 'deny' : 'approve' } : {}),
      },
      sentAt,
      disconnectedAt: settledAt,
    });
    entry.reject(new MobileActionUncertainError(action.id, category));
    return true;
  }

  private retiring = false;

  private notifyConnection(up: boolean): void {
    const generation = this.linkId;
    for (const fn of [...this.connectionFns]) {
      if (up && this.connectionId !== generation) break;
      if (!this.connectionFns.has(fn)) continue;
      try {
        fn(up);
      } catch {
        console.warn('Mobile connection listener failed');
      }
    }
  }

  private handleDisconnect(reason: string): void {
    const lost = this.connectionId;
    this.link = null;
    const disconnectedAt = this.now();
    let uncertainChanged = false;

    for (const entry of [...this.inFlight.values()]) {
      if (this.interrupt(entry, reason, undefined, disconnectedAt)) uncertainChanged = true;
    }

    // Nothing left in a local queue reached this link.
    this.dropQueued('disconnected_before_dispatch');

    // Every terminal and chat must release its old subscriptions before
    // hearing that a new link is ready. A listener can attach another
    // link synchronously, or even replace it again in the same turn.
    if (!lost || this.retiring) {
      if (uncertainChanged) this.emitUncertain();
      return;
    }
    this.retiring = true;
    try {
      if (uncertainChanged) this.emitUncertain();
      this.notifyConnection(false);
    } finally {
      this.retiring = false;
    }
    if (this.connected) this.notifyConnection(true);
  }

  private emitUncertain() {
    const owner = this.reviews;
    const previous = owner.published;
    owner.published = this.getUncertainActions();
    if (owner.read?.kind === 'hydrate') {
      for (const item of owner.published) owner.read.touched.add(item.id);
    } else owner.read = undefined;
    const receipt = this.persistReviews?.(owner.published, previous);
    if (receipt) owner.writing++;
    this.onUncertainChange?.(owner.published);
    return receipt
      ?.catch(() => {
        if (owner === this.reviews) {
          owner.storageFailed = true;
          this.onReviewStorageError?.();
        }
        return new Set<string>();
      })
      .finally(() => {
        owner.writing--;
      });
  }
}
