// Mobile Operations Client with:
//   1. Strict versioned mobile v1 allowlist enforcement (`assertAllowedMobileOp`)
//   2. Separate bounded queues for `control` commands and `terminal` inputs,
//      each with a bounded number of operations in flight
//   3. Reconnect Safety Invariant (PLAN.md §8.4):
//        On disconnect, EVERY in-flight (and unsent queued) approval, chat submission,
//        or terminal input whose outcome is unknown transitions to `uncertain` state
//        and is NEVER automatically resent on reconnect. Only explicit user action
//        (`explicitlyResendUncertain` or `dismissUncertain`) can resolve it.
//
// Operations reach the Hub through a MobileOpLink (`./hubLink.ts`: the Hub's
// own routes over the phone's hublink session).

import type { UncertainActionRecord } from '../storage/idb.ts';
import {
  MOBILE_OP_SET_VERSION,
  assertAllowedMobileOp,
  mutatingCategoryOf,
  queueKindOf,
  type MobileAllowedOp,
  type MobileMutatingCategory,
} from './allowlist.ts';
import { HubOpError, type MobileOpEvent, type MobileOpLink } from './hubLink.ts';
import { BoundedQueue, type BoundedQueueStats, type QueueOverflowPolicy } from './queues.ts';

export const DEFAULT_CONTROL_QUEUE_MAX_ITEMS = 64;
export const DEFAULT_CONTROL_QUEUE_MAX_BYTES = 256 * 1024;
export const DEFAULT_TERMINAL_QUEUE_MAX_ITEMS = 128;
export const DEFAULT_TERMINAL_QUEUE_MAX_BYTES = 64 * 1024;
/** Operations of a queue the link carries at once; the rest wait queued. */
export const DEFAULT_CONTROL_MAX_IN_FLIGHT = 16;
export const DEFAULT_TERMINAL_MAX_IN_FLIGHT = 64;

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

export interface MobileOpsClientOptions {
  readonly controlQueueMaxItems?: number;
  readonly controlQueueMaxBytes?: number;
  readonly controlOverflowPolicy?: QueueOverflowPolicy;
  readonly terminalQueueMaxItems?: number;
  readonly terminalQueueMaxBytes?: number;
  readonly terminalOverflowPolicy?: QueueOverflowPolicy;
  readonly controlMaxInFlight?: number;
  readonly terminalMaxInFlight?: number;
  readonly now?: () => number;
  readonly initialUncertain?: readonly UncertainActionRecord[];
  readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  readonly onEvent?: (event: MobileWireEvent) => void;
}

type QueueKind = 'control' | 'terminal';

interface OutboundEntry {
  readonly action: TrackedAction;
  readonly queue: QueueKind;
  readonly resolve: (reply: MobileWireReply) => void;
  readonly reject: (err: Error) => void;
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

function inferUncertainOp(item: UncertainActionRecord): MobileAllowedOp {
  if (item.kind === 'chat') return 'chat.send';
  if (item.kind === 'terminal') return 'terminal.input';
  if (typeof item.payload.questionId === 'string') return 'chat.answer';
  return item.payload.decision === 'deny' ? 'chat.deny' : 'chat.approve';
}

export class MobileOpsClient {
  private readonly controlQueue: BoundedQueue<OutboundEntry>;
  private readonly terminalQueue: BoundedQueue<OutboundEntry>;
  private readonly maxInFlight: Readonly<Record<QueueKind, number>>;
  private readonly now: () => number;
  private readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  private readonly onEvent?: (event: MobileWireEvent) => void;

  private link: MobileOpLink | null = null;
  private seq = 0;

  private readonly inFlight = new Map<string, OutboundEntry>();
  private readonly uncertain = new Map<string, UncertainActionRecord>();
  private readonly uncertainMeta = new Map<string, { readonly op: MobileAllowedOp }>();

  constructor(opts?: MobileOpsClientOptions) {
    this.now = opts?.now ?? (() => Date.now());
    this.onUncertainChange = opts?.onUncertainChange;
    this.onEvent = opts?.onEvent;
    this.maxInFlight = {
      control: Math.max(1, opts?.controlMaxInFlight ?? DEFAULT_CONTROL_MAX_IN_FLIGHT),
      terminal: Math.max(1, opts?.terminalMaxInFlight ?? DEFAULT_TERMINAL_MAX_IN_FLIGHT),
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

  get controlQueueStats(): BoundedQueueStats {
    return this.controlQueue.stats();
  }

  get terminalQueueStats(): BoundedQueueStats {
    return this.terminalQueue.stats();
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
      if (this.link === link) this.onEvent?.(ev);
    });
    link.onClose((reason) => {
      if (this.link === link) {
        this.handleDisconnect(reason);
      }
    });

    // Only actions queued while connecting can flush; uncertain actions are
    // strictly quarantined and NEVER flushed automatically.
    this.flushQueues();
  }

  /** Detaches the current link and triggers reconnect-safety quarantine for in-flight mutating ops. */
  detachLink(reason = 'disconnected'): void {
    const prev = this.link;
    this.handleDisconnect(reason);
    prev?.close(reason);
  }

  /**
   * Executes a mobile operation through the strict v1 allowlist and bounded queues.
   * Rejects immediately with `MobileOpForbiddenError` for any disallowed op (files, vault,
   * VS Code, GUI, generic HTTP forwarding, etc.).
   */
  invoke(
    rawOp: string,
    params: Record<string, unknown> = {},
    meta?: { readonly targetId?: string; readonly summary?: string },
  ): { readonly action: TrackedAction; readonly promise: Promise<MobileWireReply> } {
    const op = assertAllowedMobileOp(rawOp);
    const category = mutatingCategoryOf(op);
    const id = `mop_${++this.seq}_${this.now()}`;
    const createdAt = this.now();
    // What the operation weighs in its queue: its parameters as JSON.
    const size = op.length + JSON.stringify(params).length;

    const action: TrackedAction = {
      id,
      op,
      category,
      targetId: meta?.targetId ?? String(params.chatId ?? params.terminal ?? params.approvalId ?? params.questionId ?? ''),
      summary: meta?.summary ?? this.defaultSummary(op, params),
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
    };

    const queue = queueKind === 'terminal' ? this.terminalQueue : this.controlQueue;
    const { dropped } = queue.enqueue(entry, size);
    for (const d of dropped) {
      d.action.state = 'failed';
      d.action.error = 'dropped_queue_overflow';
      d.reject(new Error(`Dropped queued op ${d.action.id} due to queue overflow`));
    }

    this.flushQueues();
    return { action, promise };
  }

  // ---- Convenience typed v1 mobile operations ----

  listMachines() {
    return this.invoke('machines.list', {});
  }

  listInbox(machineId?: string) {
    return this.invoke('inbox.list', machineId ? { machineId } : {});
  }

  subscribeInbox() {
    return this.invoke('inbox.subscribe', {});
  }

  /** Marks the chat seen up to seq (the sequence number of its last event shown). */
  markInboxSeen(machineId: string, chatId: string, seq: number) {
    return this.invoke('inbox.markSeen', { machineId, chatId, seq }, { targetId: chatId });
  }

  listChats(machineId: string) {
    return this.invoke('chat.list', { machineId });
  }

  subscribeChat(machineId: string, chatId: string, opts?: { readonly from?: number; readonly tail?: number }) {
    return this.invoke(
      'chat.subscribe',
      {
        machineId,
        chatId,
        ...(opts?.from !== undefined ? { from: opts.from } : {}),
        ...(opts?.tail !== undefined ? { tail: opts.tail } : {}),
      },
      { targetId: chatId },
    );
  }

  unsubscribeChat(machineId: string, chatId: string) {
    return this.invoke('chat.unsubscribe', { machineId, chatId }, { targetId: chatId });
  }

  sendChatMessage(chatId: string, text: string, machineId: string, clientId?: string) {
    return this.invoke(
      'chat.send',
      { machineId, chatId, text, ...(clientId ? { clientId } : {}) },
      { targetId: chatId, summary: text.slice(0, 80) },
    );
  }

  submitApproval(input: {
    readonly machineId: string;
    readonly chatId: string;
    readonly approvalId: string;
    readonly decision: 'approve' | 'deny';
    readonly optionId?: string;
    readonly summary?: string;
  }) {
    const op: MobileAllowedOp = input.decision === 'approve' ? 'chat.approve' : 'chat.deny';
    return this.invoke(
      op,
      {
        machineId: input.machineId,
        chatId: input.chatId,
        approvalId: input.approvalId,
        ...(input.optionId ? { optionId: input.optionId } : {}),
      },
      {
        targetId: input.approvalId,
        summary: input.summary ?? `${input.decision}: ${input.approvalId}`,
      },
    );
  }

  answerQuestion(input: {
    readonly machineId: string;
    readonly chatId: string;
    readonly questionId: string;
    readonly answers?: Record<string, string[]>;
    readonly cancelled?: boolean;
    readonly summary?: string;
  }) {
    return this.invoke(
      'chat.answer',
      {
        machineId: input.machineId,
        chatId: input.chatId,
        questionId: input.questionId,
        ...(input.cancelled ? { cancelled: true } : { answers: input.answers ?? {} }),
      },
      {
        targetId: input.questionId,
        summary: input.summary ?? `answer: ${input.questionId}`,
      },
    );
  }

  cancelChat(machineId: string, chatId: string) {
    return this.invoke('chat.cancel', { machineId, chatId }, { targetId: chatId });
  }

  getLayout(machineId: string) {
    return this.invoke('terminal.layout', { machineId });
  }

  listTerminals(machineId: string) {
    return this.invoke('terminal.list', { machineId });
  }

  subscribeTerminal(
    machineId: string,
    terminal: string,
    size?: { readonly cols: number; readonly rows: number; readonly history?: number },
  ) {
    return this.invoke('terminal.subscribe', { machineId, terminal, ...(size ?? {}) }, { targetId: terminal });
  }

  unsubscribeTerminal(machineId: string, terminal: string) {
    return this.invoke('terminal.unsubscribe', { machineId, terminal }, { targetId: terminal });
  }

  resizeTerminal(machineId: string, terminal: string, cols: number, rows: number) {
    return this.invoke('terminal.resize', { machineId, terminal, cols, rows }, { targetId: terminal });
  }

  focusTerminal(machineId: string, terminal: string, focused = true) {
    return this.invoke('terminal.focus', { machineId, terminal, focused }, { targetId: terminal });
  }

  sendTerminalInput(machineId: string, terminal: string, data: string) {
    return this.invoke(
      'terminal.input',
      { machineId, terminal, data },
      { targetId: terminal, summary: data.replace(/\r?\n/g, '↵').slice(0, 64) },
    );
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
   * User explicitly chooses to resend an uncertain action AFTER inspecting the reconnected state.
   * Removes the uncertain entry and issues a brand-new invocation with a new ID.
   */
  explicitlyResendUncertainAction(actionId: string): { readonly action: TrackedAction; readonly promise: Promise<MobileWireReply> } {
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
  }

  private flushQueue(kind: QueueKind, queue: BoundedQueue<OutboundEntry>): void {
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
    link.execute(action.op, action.params).then(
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
    this.link = null;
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
    for (const queue of [this.controlQueue, this.terminalQueue]) {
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

  private defaultSummary(op: MobileAllowedOp, params: Record<string, unknown>): string {
    if (op === 'chat.send' && typeof params.text === 'string') return params.text.slice(0, 80);
    if (op === 'terminal.input' && typeof params.data === 'string') return params.data.slice(0, 64);
    if ((op === 'chat.approve' || op === 'chat.deny') && typeof params.approvalId === 'string') {
      return `${op} (${params.approvalId})`;
    }
    if (op === 'chat.answer' && typeof params.questionId === 'string') {
      return `${op} (${params.questionId})`;
    }
    return op;
  }

  private emitUncertain(): void {
    this.onUncertainChange?.(this.getUncertainActions());
  }
}
