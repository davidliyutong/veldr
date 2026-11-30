// Mobile Operations Client with:
//   1. Strict versioned mobile v1 allowlist enforcement (`assertAllowedMobileOp`)
//   2. Separate bounded queues for `control` commands and `terminal` inputs
//   3. Reconnect Safety Invariant (PLAN.md §8.4):
//        On disconnect, EVERY in-flight (and unsent queued) approval, chat submission,
//        or terminal input whose outcome is unknown transitions to `uncertain` state
//        and is NEVER automatically resent on reconnect. Only explicit user action
//        (`explicitlyResendUncertain` or `dismissUncertain`) can resolve it.

import { utf8Decode, utf8Encode } from '../../../backend/shared/push/hpke.ts';
import type { UncertainActionRecord } from '../storage/idb.ts';
import type { Transport } from '../transport/transport.ts';
import {
  MOBILE_OP_SET_VERSION,
  assertAllowedMobileOp,
  mutatingCategoryOf,
  queueKindOf,
  type MobileAllowedOp,
  type MobileMutatingCategory,
} from './allowlist.ts';
import { BoundedQueue, type BoundedQueueStats, type QueueOverflowPolicy } from './queues.ts';

export const DEFAULT_CONTROL_QUEUE_MAX_ITEMS = 64;
export const DEFAULT_CONTROL_QUEUE_MAX_BYTES = 256 * 1024;
export const DEFAULT_TERMINAL_QUEUE_MAX_ITEMS = 128;
export const DEFAULT_TERMINAL_QUEUE_MAX_BYTES = 64 * 1024;

export interface MobileWireRequest {
  readonly v: typeof MOBILE_OP_SET_VERSION;
  readonly id: string;
  readonly op: MobileAllowedOp;
  readonly params: Record<string, unknown>;
  readonly ts: number;
}

export interface MobileWireReply {
  readonly v: typeof MOBILE_OP_SET_VERSION;
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface MobileWireEvent {
  readonly v: typeof MOBILE_OP_SET_VERSION;
  readonly event: 'inbox.update' | 'chat.message' | 'chat.approval' | 'terminal.output' | 'session.notice';
  readonly data: Record<string, unknown>;
}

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
  readonly now?: () => number;
  readonly initialUncertain?: readonly UncertainActionRecord[];
  readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  readonly onEvent?: (event: MobileWireEvent) => void;
}

interface OutboundEntry {
  readonly action: TrackedAction;
  readonly wireBytes: Uint8Array;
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

export class MobileOpsClient {
  private readonly controlQueue: BoundedQueue<OutboundEntry>;
  private readonly terminalQueue: BoundedQueue<OutboundEntry>;
  private readonly now: () => number;
  private readonly onUncertainChange?: (items: readonly UncertainActionRecord[]) => void;
  private readonly onEvent?: (event: MobileWireEvent) => void;

  private transport: Transport | null = null;
  private controlPaused = false;
  private seq = 0;

  private readonly inFlight = new Map<string, OutboundEntry>();
  private readonly uncertain = new Map<string, UncertainActionRecord>();
  private readonly uncertainMeta = new Map<string, { readonly op: MobileAllowedOp }>();

  constructor(opts?: MobileOpsClientOptions) {
    this.now = opts?.now ?? (() => Date.now());
    this.onUncertainChange = opts?.onUncertainChange;
    this.onEvent = opts?.onEvent;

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
      }
    }
  }

  get connected(): boolean {
    return this.transport !== null;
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
      const op: MobileAllowedOp =
        item.kind === 'chat'
          ? 'chat.send'
          : item.kind === 'terminal'
            ? 'terminal.input'
            : item.payload.decision === 'deny'
              ? 'chat.deny'
              : 'chat.approve';
      this.uncertainMeta.set(item.id, { op });
    }
  }

  /**
   * Attaches a live Noise-encrypted Transport.
   * NEVER resends any `uncertain` actions from a prior disconnected session!
   */
  attachTransport(transport: Transport): void {
    if (this.transport === transport) return;
    if (this.transport) {
      this.handleDisconnect('replaced_transport');
    }

    this.transport = transport;
    this.controlPaused = false;

    transport.lanes.control.onDrain(() => {
      if (this.transport !== transport) return;
      this.controlPaused = false;
      this.flushQueues();
    });

    transport.lanes.control.onMessage((msg) => {
      if (this.transport !== transport) return;
      this.handleInboundFrame(msg);
    });

    transport.lanes.events.onMessage((msg) => {
      if (this.transport !== transport) return;
      this.handleInboundFrame(msg);
    });

    transport.onClose((reason) => {
      if (this.transport === transport) {
        this.handleDisconnect(reason);
      }
    });

    // Only non-mutating idempotent ops that may be queued while connecting can flush;
    // uncertain actions are strictly quarantined and NEVER flushed automatically.
    this.flushQueues();
  }

  /** Detaches the current transport and triggers reconnect-safety quarantine for in-flight mutating ops. */
  detachTransport(reason = 'disconnected'): void {
    const prev = this.transport;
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

    const wireReq: MobileWireRequest = {
      v: MOBILE_OP_SET_VERSION,
      id,
      op,
      params,
      ts: createdAt,
    };
    const wireBytes = utf8Encode(JSON.stringify(wireReq));

    const action: TrackedAction = {
      id,
      op,
      category,
      targetId: meta?.targetId ?? String(params.chatId ?? params.terminal ?? params.approvalId ?? ''),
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

    const entry: OutboundEntry = {
      action,
      wireBytes,
      resolve: resolveFn,
      reject: rejectFn,
    };

    const queue = queueKindOf(op) === 'terminal' ? this.terminalQueue : this.controlQueue;
    const { dropped } = queue.enqueue(entry, wireBytes.byteLength);
    for (const d of dropped) {
      d.action.state = 'failed';
      d.action.error = 'dropped_queue_overflow';
      d.reject(new Error(`Dropped queued op ${d.action.id} due to queue overflow`));
    }

    this.flushQueues();
    return { action, promise };
  }

  // ---- Convenience typed v1 mobile operations ----

  listInbox(machineId?: string) {
    return this.invoke('inbox.list', machineId ? { machineId } : {});
  }

  markInboxSeen(eventId: string) {
    return this.invoke('inbox.markSeen', { eventId }, { targetId: eventId });
  }

  sendChatMessage(chatId: string, text: string, machineId: string) {
    return this.invoke('chat.send', { machineId, chatId, text }, { targetId: chatId, summary: text.slice(0, 80) });
  }

  submitApproval(input: {
    readonly machineId: string;
    readonly chatId: string;
    readonly approvalId: string;
    readonly decision: 'approve' | 'deny';
    readonly summary?: string;
  }) {
    const op: MobileAllowedOp = input.decision === 'approve' ? 'chat.approve' : 'chat.deny';
    return this.invoke(
      op,
      { machineId: input.machineId, chatId: input.chatId, approvalId: input.approvalId },
      {
        targetId: input.approvalId,
        summary: input.summary ?? `${input.decision}: ${input.approvalId}`,
      },
    );
  }

  subscribeTerminal(machineId: string, terminal: string) {
    return this.invoke('terminal.subscribe', { machineId, terminal }, { targetId: terminal });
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
    let op: MobileAllowedOp;
    if (meta) {
      op = meta.op;
    } else if (rec.kind === 'chat') {
      op = 'chat.send';
    } else if (rec.kind === 'terminal') {
      op = 'terminal.input';
    } else {
      op = rec.payload.decision === 'deny' ? 'chat.deny' : 'chat.approve';
    }

    this.uncertain.delete(actionId);
    this.uncertainMeta.delete(actionId);
    this.emitUncertain();

    return this.invoke(op, { ...rec.payload }, { targetId: rec.targetId, summary: rec.summary });
  }

  // ---- Internal transport dispatch & disconnect safety ----

  private flushQueues(): void {
    if (!this.transport || this.controlPaused) return;

    // Control commands (inbox/chat/approvals) take priority over terminal input bursts.
    while (this.transport && !this.controlPaused) {
      const next = this.controlQueue.dequeue() ?? this.terminalQueue.dequeue();
      if (!next) break;

      next.action.state = 'in_flight';
      next.action.sentAt = this.now();
      this.inFlight.set(next.action.id, next);

      const ok = this.transport.lanes.control.send(next.wireBytes);
      if (!ok) {
        this.controlPaused = true;
      }
    }
  }

  private handleDisconnect(reason: string): void {
    this.transport = null;
    this.controlPaused = false;
    const disconnectedAt = this.now();
    let uncertainChanged = false;

    // 1. Every in-flight mutating action (approval, chat submit, terminal input) has an
    //    UNKNOWN outcome on the Hub -> transition to `uncertain` and NEVER auto-resend!
    for (const [id, entry] of this.inFlight) {
      const cat = entry.action.category;
      if (cat !== null) {
        entry.action.state = 'uncertain';
        entry.action.settledAt = disconnectedAt;
        this.uncertain.set(id, {
          id,
          kind: cat,
          targetId: entry.action.targetId,
          summary: entry.action.summary,
          payload: {
            ...entry.action.params,
            ...(cat === 'approval' ? { decision: entry.action.op === 'chat.deny' ? 'deny' : 'approve' } : {}),
          },
          sentAt: entry.action.sentAt ?? entry.action.createdAt,
          disconnectedAt,
        });
        this.uncertainMeta.set(id, { op: entry.action.op });
        uncertainChanged = true;
        entry.reject(new MobileActionUncertainError(id, cat));
      } else {
        entry.action.state = 'failed';
        entry.action.error = reason;
        entry.reject(new Error(`Disconnected before reply (${reason})`));
      }
    }
    this.inFlight.clear();

    // 2. Also purge any still-queued mutating actions so reconnecting NEVER fires stale
    //    approvals, chat submits, or terminal inputs automatically!
    const drainAndQuarantine = (queue: BoundedQueue<OutboundEntry>) => {
      const queued = queue.drainAll();
      for (const entry of queued) {
        const cat = entry.action.category;
        if (cat !== null) {
          entry.action.state = 'uncertain';
          entry.action.settledAt = disconnectedAt;
          this.uncertain.set(entry.action.id, {
            id: entry.action.id,
            kind: cat,
            targetId: entry.action.targetId,
            summary: entry.action.summary,
            payload: {
              ...entry.action.params,
              ...(cat === 'approval' ? { decision: entry.action.op === 'chat.deny' ? 'deny' : 'approve' } : {}),
            },
            sentAt: entry.action.createdAt,
            disconnectedAt,
          });
          this.uncertainMeta.set(entry.action.id, { op: entry.action.op });
          uncertainChanged = true;
          entry.reject(new MobileActionUncertainError(entry.action.id, cat));
        } else {
          entry.action.state = 'failed';
          entry.action.error = reason;
          entry.reject(new Error(`Disconnected while queued (${reason})`));
        }
      }
    };

    drainAndQuarantine(this.controlQueue);
    drainAndQuarantine(this.terminalQueue);

    if (uncertainChanged) {
      this.emitUncertain();
    }
  }

  private handleInboundFrame(raw: Uint8Array): void {
    let parsed: Record<string, unknown>;
    try {
      const val: unknown = JSON.parse(utf8Decode(raw));
      if (!val || typeof val !== 'object' || Array.isArray(val)) return;
      parsed = val as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof parsed.id === 'string' && typeof parsed.ok === 'boolean') {
      const entry = this.inFlight.get(parsed.id);
      if (!entry) return;
      this.inFlight.delete(parsed.id);
      const reply: MobileWireReply = {
        v: MOBILE_OP_SET_VERSION,
        id: parsed.id,
        ok: parsed.ok,
        ...(parsed.result !== undefined ? { result: parsed.result } : {}),
        ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
      };
      entry.action.settledAt = this.now();
      entry.action.state = reply.ok ? 'acked' : 'failed';
      if (!reply.ok) entry.action.error = reply.error ?? 'hub_error';
      entry.resolve(reply);
      return;
    }

    if (typeof parsed.event === 'string' && parsed.data && typeof parsed.data === 'object') {
      this.onEvent?.({
        v: MOBILE_OP_SET_VERSION,
        event: parsed.event as MobileWireEvent['event'],
        data: parsed.data as Record<string, unknown>,
      });
    }
  }

  private defaultSummary(op: MobileAllowedOp, params: Record<string, unknown>): string {
    if (op === 'chat.send' && typeof params.text === 'string') return params.text.slice(0, 80);
    if (op === 'terminal.input' && typeof params.data === 'string') return params.data.slice(0, 64);
    if ((op === 'chat.approve' || op === 'chat.deny') && typeof params.approvalId === 'string') {
      return `${op} (${params.approvalId})`;
    }
    return op;
  }

  private emitUncertain(): void {
    this.onUncertainChange?.(this.getUncertainActions());
  }
}
