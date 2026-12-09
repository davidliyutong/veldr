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
  type MobileQueueKind,
} from './allowlist.ts';
import { HubOpError, type MobileOpEvent, type MobileOpLink } from './hubLink.ts';
import { BoundedQueue, type BoundedQueueStats, type QueueOverflowPolicy } from './queues.ts';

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

type QueueKind = MobileQueueKind;

interface OutboundEntry {
  readonly action: TrackedAction;
  readonly queue: QueueKind;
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

function inferUncertainOp(item: UncertainActionRecord): MobileAllowedOp {
  if (item.kind === 'chat') return 'chat.send';
  if (item.kind === 'terminal') return 'terminal.input';
  if (item.kind === 'session') return 'agents.choose';
  if (typeof item.payload.questionId === 'string') return 'chat.answer';
  return item.payload.decision === 'deny' ? 'chat.deny' : 'chat.approve';
}

/** A terminal's input as an operation carries it: text when it is UTF-8,
 * else its bytes in base64. */
export function terminalPayload(data: string | Uint8Array): { readonly data: string } | { readonly bytes: string } {
  if (typeof data === 'string') return { data };
  try {
    return { data: new TextDecoder('utf-8', { fatal: true }).decode(data) };
  } catch {
    let bin = '';
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return { bytes: btoa(bin) };
  }
}

/** How a terminal's input reads in the list of actions of unknown outcome:
 * its text with control characters in caret notation (^C, ^[ for Esc). */
function inputSummary(p: { readonly data: string } | { readonly bytes: string }): string {
  if (!('data' in p)) return `⟨${Math.floor((p.bytes.length * 3) / 4)} B⟩`;
  let out = '';
  for (const ch of p.data) {
    const c = ch.codePointAt(0)!;
    out += ch === '\r' || ch === '\n' ? '↵' : c < 0x20 ? `^${String.fromCharCode(c + 64)}` : c === 0x7f ? '^?' : ch;
    if (out.length >= 64) break;
  }
  return out.slice(0, 64);
}

export class MobileOpsClient {
  private readonly controlQueue: BoundedQueue<OutboundEntry>;
  private readonly terminalQueue: BoundedQueue<OutboundEntry>;
  private readonly pollQueue: BoundedQueue<OutboundEntry>;
  private readonly maxInFlight: Readonly<Record<QueueKind, number>>;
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
  inFlightOf(kind: QueueKind): number {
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
   * Executes a mobile operation through the strict v1 allowlist and bounded queues.
   * Rejects immediately with `MobileOpForbiddenError` for any disallowed op (files, vault,
   * VS Code, GUI, generic HTTP forwarding, etc.).
   */
  invoke(
    rawOp: string,
    params: Record<string, unknown> = {},
    meta?: { readonly targetId?: string; readonly summary?: string; readonly signal?: AbortSignal },
  ): { readonly action: TrackedAction; readonly promise: Promise<MobileWireReply> } {
    const op = assertAllowedMobileOp(rawOp);
    const signal = meta?.signal;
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

  private queueOf(kind: QueueKind): BoundedQueue<OutboundEntry> {
    return kind === 'terminal' ? this.terminalQueue : kind === 'poll' ? this.pollQueue : this.controlQueue;
  }

  // ---- Convenience typed v1 mobile operations ----

  /** What the Hub tells of itself (GET /api/backend/config): its name (`hub_name`) among it. */
  hubInfo() {
    return this.invoke('hub.info', {});
  }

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

  /** Reads one page of a chat's stored events, before or after a sequence
   * number (GET …/p/chat/events): the way to its history that replays nothing. */
  readChat(machineId: string, chatId: string, page: { readonly before?: number; readonly after?: number; readonly limit?: number }) {
    return this.invoke(
      'chat.read',
      {
        machineId,
        chatId,
        ...(page.before !== undefined ? { before: page.before } : { after: page.after ?? 0 }),
        ...(page.limit !== undefined ? { limit: page.limit } : {}),
      },
      { targetId: chatId },
    );
  }

  /** Attaches a chat for a view (named ref; by default, one per chat): after
   * from, or cold, its last tail events or a window around a sequence number. */
  subscribeChat(
    machineId: string,
    chatId: string,
    opts?: { readonly from?: number; readonly tail?: number; readonly around?: number; readonly ref?: string },
  ) {
    return this.invoke(
      'chat.subscribe',
      {
        machineId,
        chatId,
        ...(opts?.from !== undefined ? { from: opts.from } : {}),
        ...(opts?.tail !== undefined ? { tail: opts.tail } : {}),
        ...(opts?.around !== undefined ? { around: opts.around } : {}),
        ...(opts?.ref !== undefined ? { ref: opts.ref } : {}),
      },
      { targetId: chatId },
    );
  }

  unsubscribeChat(machineId: string, chatId: string, ref?: string) {
    return this.invoke('chat.unsubscribe', { machineId, chatId, ...(ref !== undefined ? { ref } : {}) }, { targetId: chatId });
  }

  sendChatMessage(chatId: string, text: string, machineId: string, clientId?: string, delivery?: 'queue' | 'steer' | 'interrupt') {
    return this.invoke(
      'chat.send',
      { machineId, chatId, text, ...(clientId ? { clientId } : {}), ...(delivery ? { delivery } : {}) },
      { targetId: chatId, summary: text.slice(0, 80) },
    );
  }

  /** Answers a permission: an option of it (optionId), else its allow or
   * reject option; cancelled (a deny) cancels it. */
  submitApproval(input: {
    readonly machineId: string;
    readonly chatId: string;
    readonly approvalId: string;
    readonly decision: 'approve' | 'deny';
    readonly optionId?: string;
    readonly cancelled?: boolean;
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
        ...(input.cancelled && op === 'chat.deny' ? { cancelled: true } : {}),
      },
      {
        targetId: input.approvalId,
        // Words for the user, or none (the page names the kind): never the request's id.
        summary: input.summary ?? '',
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
        summary: input.summary ?? '',
      },
    );
  }

  /** Ends a chat's agent; the chat stays, closed (the next prompt resumes it). */
  closeChat(machineId: string, chatId: string) {
    return this.invoke('chat.close', { machineId, chatId }, { targetId: chatId });
  }

  /** Ends a terminal's program (its pane goes once a desktop sees it end).
   * Ending one that ended already does nothing; never sent again by itself. */
  killTerminal(machineId: string, terminal: string) {
    return this.invoke('terminal.kill', { machineId, terminal }, { targetId: terminal });
  }

  /** Archives a chat, or (archived false) takes it back. */
  archiveChat(machineId: string, chatId: string, archived = true) {
    return this.invoke(archived ? 'chat.archive' : 'chat.unarchive', { machineId, chatId }, { targetId: chatId });
  }

  /** Opens a side chat of a chat (`/btw`): a chat of its own, forked by the
   * agent from the chat's newest finished reply while the chat goes on. */
  sideChat(machineId: string, chatId: string, title?: string) {
    return this.invoke('chat.side', { machineId, chatId, ...(title ? { title } : {}) }, { targetId: chatId, summary: title ?? '' });
  }

  cancelChat(machineId: string, chatId: string) {
    return this.invoke('chat.cancel', { machineId, chatId }, { targetId: chatId });
  }

  /** Sets a configuration option of the chat (its model, effort, mode). */
  configureChat(machineId: string, chatId: string, config: string, value: string) {
    return this.invoke('chat.configure', { machineId, chatId, config, value }, { targetId: chatId });
  }

  /** Withdraws a queued message before the agent took it. */
  withdrawQueued(machineId: string, chatId: string, message: string) {
    return this.invoke('chat.withdraw', { machineId, chatId, message }, { targetId: chatId });
  }

  /** Hands a queued message to the running turn (steer) or ends the turn for it (interrupt). */
  steerQueued(machineId: string, chatId: string, message: string, delivery: 'steer' | 'interrupt' = 'steer') {
    return this.invoke('chat.steer', { machineId, chatId, message, delivery }, { targetId: chatId });
  }

  compactChat(machineId: string, chatId: string, instructions?: string) {
    return this.invoke('chat.compact', { machineId, chatId, ...(instructions ? { instructions } : {}) }, { targetId: chatId });
  }

  stopChatTask(machineId: string, chatId: string, task: string) {
    return this.invoke('chat.stopTask', { machineId, chatId, task }, { targetId: chatId });
  }

  /** Follows machine m's terminals (their records and events) until unwatchTerminals. */
  watchTerminals(machineId: string) {
    return this.invoke('terminal.watch', { machineId });
  }

  unwatchTerminals(machineId: string) {
    return this.invoke('terminal.unwatch', { machineId });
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

  /** Types into a terminal: text, or the bytes a terminal view encoded
   * (sent as text when they are UTF-8). */
  sendTerminalInput(machineId: string, terminal: string, data: string | Uint8Array) {
    const payload = terminalPayload(data);
    return this.invoke('terminal.input', { machineId, terminal, ...payload }, { targetId: terminal, summary: inputSummary(payload) });
  }

  /** Reads a page of a coding agent's transcript on machine m (s: the
   * route's `<kind>~<session>~<from>[~b]`), waiting up to wait ms for one
   * not written yet (a long poll, in the poll queue); ended by signal. */
  tailTranscript(machineId: string, s: string, wait: number, signal?: AbortSignal) {
    return this.invoke(
      'agents.tail',
      { machineId, s, ...(wait > 0 ? { wait } : {}) },
      { targetId: machineId, ...(signal ? { signal } : {}) },
    );
  }

  /** Whether machine m has the transcript of session (of kind), run in cwd. */
  resolveSession(machineId: string, kind: string, session: string, cwd?: string) {
    return this.invoke('agents.resolve', { machineId, kind, session, ...(cwd ? { cwd } : {}) }, { targetId: session });
  }

  /** The sessions machine m offers for the agent in terminal. */
  sessionCandidates(machineId: string, terminal: string, signal?: AbortSignal) {
    return this.invoke('agents.candidates', { machineId, terminal }, { targetId: terminal, ...(signal ? { signal } : {}) });
  }

  /** The user's choice of the session of the agent in terminal ("": none of
   * those offered). Its outcome unknown, it is never sent again by itself. */
  chooseSession(machineId: string, terminal: string, session: string, summary?: string) {
    return this.invoke('agents.choose', { machineId, terminal, session }, { targetId: terminal, summary: summary ?? '' });
  }

  /** The terminal's own answers to its program on stream s (automatic input). */
  answerTerminal(machineId: string, terminal: string, s: number, bytes: Uint8Array) {
    return this.invoke('terminal.answer', { machineId, terminal, s, ...terminalPayload(bytes) }, { targetId: terminal });
  }

  /** Acknowledges n bytes of stream s that the terminal's view drew. */
  ackTerminal(machineId: string, terminal: string, s: number, n: number) {
    return this.invoke('terminal.ack', { machineId, terminal, s, n }, { targetId: terminal });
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
    this.flushQueue('poll', this.pollQueue);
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

  private defaultSummary(op: MobileAllowedOp, params: Record<string, unknown>): string {
    if (op === 'chat.send' && typeof params.text === 'string') return params.text.slice(0, 80);
    if (op === 'terminal.input' && (typeof params.data === 'string' || typeof params.bytes === 'string'))
      return inputSummary(typeof params.data === 'string' ? { data: params.data } : { bytes: params.bytes as string });
    // An action of unknown outcome is shown with its summary: words for the
    // user, or none (the page names its kind), never an operation's or a
    // request's id.
    if (op === 'chat.approve' || op === 'chat.deny' || op === 'chat.answer' || op === 'agents.choose') return '';
    return op;
  }

  private emitUncertain(): void {
    this.onUncertainChange?.(this.getUncertainActions());
  }
}
