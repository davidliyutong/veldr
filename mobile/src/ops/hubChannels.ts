// Terminal (`/api/v1/term`) and Chat (`/api/p/chat/ws`) WebSocket channel implementations
// carried over a Mobile hublink session.
//
// A view's chat subscription is told under its name (ref): its attach's
// answer (`chat.attached`), then its events (`chat.event`). A terminal's
// stream is told by its number: its attach's answer (`terminal.attached`,
// before the stream's first frame), its output as it came (`terminal.output`,
// bytes the view acknowledges once drawn, `terminal.ack`) and an observed
// terminal's new size (`terminal.resize`). What the Hub ends while the
// session goes on is told as a `session.notice`, so the app attaches again: a
// view's chat subscription it detached (`chat.detached`, with its code), a
// terminal stream it closed (`terminal.closed`, with its reason), and every
// one of them, with `terminal.channelClosed`, when it closed the whole
// channel (the codes `channel_closed`).
import { uncertainChatAck } from '@workspace/conversation/chatProtocol';
import {
  isSyncKind,
  type TerminalSync,
  type Display,
  creditFrame,
  decodeFrame,
  encodeFrame,
  frameGrid,
  FrameKind,
} from '@workspace/terminal/protocol';
import { ChannelPermissions, optionDecision, preferredOption } from '../model/approvals.ts';
import type { HublinkChannel } from '../transport/bridge.ts';
import {
  AttachmentTable,
  createOpeningChannelPhase,
  createTimedWaiter,
  PendingRequests,
  transitionChannelClosed,
  transitionChannelOpen,
  type AttachmentEntry,
  type ChannelPhase,
  type DetachedAttachment,
  type TimedWaiter,
} from './hubChannelsState.ts';
import { HubOpError, LinkLostError, type MobileOpEventName } from './hubTypes.ts';

/** Output is acknowledged once per frame (the hub takes an ack of several
 * output frames' bytes at once, docs/features/22): what a stream's view drew
 * within ACK_FRAME_MS is acknowledged together, or at once past
 * ACK_MAX_BYTES so the program never waits on the phone's frames. */
export const ACK_FRAME_MS = 16;
export const ACK_MAX_BYTES = 64 << 10;

/** The code of what a channel the Hub ended carried. */
export const CHANNEL_CLOSED = 'channel_closed';

/** The terminal protocol's code for a machine on which no terminal core
 * runs, told to a passive subscription (plugins/terminals). */
export const NO_CORE = 'no_core';

export interface HubChannelHost {
  openChannel(path: string, onMessage: (data: string | Uint8Array) => void, onClose: (reason: string) => void): Promise<HublinkChannel>;
  emit(event: MobileOpEventName, data: Record<string, unknown>): void;
}

const key = (machine: string, id: string) => `${machine}\u0000${id}`;

function closeIfOpen(ch: HublinkChannel): void {
  if (ch.state !== 'closed') ch.close();
}

/** A channel whose messages are JSON text, opened on first use; what is sent
 * before it opened waits for it, in order. */
abstract class JsonChannel {
  protected readonly link: HubChannelHost;
  private phase: ChannelPhase = createOpeningChannelPhase();

  get dead(): boolean {
    return this.phase.kind === 'closed';
  }

  constructor(link: HubChannelHost, path: string) {
    this.link = link;
    const opening = link.openChannel(
      path,
      (data) => {
        if (!this.dead) this.receive(data);
      },
      (reason) => {
        if (!this.dead) this.closedByHub(reason);
      },
    );
    opening.then(
      (ch) => {
        if (this.phase.kind !== 'opening') {
          closeIfOpen(ch);
          return;
        }
        if (ch.state !== 'open') {
          this.closedByHub(CHANNEL_CLOSED);
          closeIfOpen(ch);
          return;
        }
        // A send can synchronously close the channel or enqueue another send.
        const { pending } = this.phase;
        for (const write of pending) {
          pending.delete(write);
          write(ch);
        }
        if (this.phase.kind === 'opening') this.phase = transitionChannelOpen(this.phase, ch);
        else closeIfOpen(ch);
      },
      (e: Error) => this.fail(e.message, e),
    );
  }

  /** Sends a message once the channel is open; rejects when it is not sent. */
  protected send(msg: string | Uint8Array): Promise<void> {
    const phase = this.phase;
    if (phase.kind === 'opening') return new Promise((resolve) => phase.pending.add((ch) => resolve(this.write(msg, ch))));
    return this.write(msg, phase.kind === 'open' ? phase.channel : undefined);
  }

  private async write(msg: string | Uint8Array, channel?: HublinkChannel): Promise<void> {
    if (!channel?.send(msg)) throw new LinkLostError('channel closed');
  }

  protected abstract receive(data: string | Uint8Array): void;

  /** Ends the channel: everything waiting fails. */
  abstract fail(reason: string, cause?: Error): void;

  /** The channel ended while the session may go on: what it carried is
   * told lost (the session's own end tells nothing, `HubOpsLink.emit`),
   * then everything waiting fails. */
  protected abstract closedByHub(reason: string): void;

  protected markDead(): void {
    const next = transitionChannelClosed(this.phase);
    this.phase = next.phase;
    next.closeChannel?.close();
    for (const write of next.abortedWrites) write();
  }
}

// ---- Terminal channel ----

type MachineBackendState =
  | { readonly kind: 'pending'; passive: boolean; readonly waiters: Set<TimedWaiter<void>> }
  | { readonly kind: 'ready'; passive: boolean }
  | { readonly kind: 'error'; readonly code: string; passive: boolean };

interface TermAttachmentMeta {
  readonly machine: string;
  readonly terminal: string;
  readonly requestedCols: number;
  readonly requestedRows: number;
  /** Per-attachment FIFO wire-write tail so input/resize/focus finish before detach. */
  tail: Promise<void>;
}

interface TermAttachResult {
  readonly stream: number;
  readonly cols: number;
  readonly rows: number;
}

type TermAttachment = AttachmentEntry<TermAttachmentMeta, number, number, TermAttachResult>;

function termError(err: { kind?: unknown; message?: unknown }): HubOpError {
  return new HubOpError(typeof err.kind === 'string' ? err.kind : 'error', typeof err.message === 'string' ? err.message : undefined);
}

/** One `/api/v1/term` channel: the machines it follows, its calls and the
 * terminals it attached. */
export class TermChannel extends JsonChannel {
  private readonly readyTimeoutMs: number;
  private readonly answerTimeoutMs: number;
  private rid = 0;
  private readonly calls = new PendingRequests<number, unknown>();
  /** The machines followed: their backends' state, and whether the phone
   * follows one only while its terminal core runs (passive). */
  private readonly machines = new Map<string, MachineBackendState>();
  private readonly attachments = new AttachmentTable<TermAttachmentMeta, number, number, TermAttachResult>();
  /** Per-(machine, terminal) drain barrier for an evicted stream whose queued
   * writes and detach frame are still hitting the wire; a subsequent attach
   * waits on it before dispatching `{ t: 'attach' }`. */
  private readonly draining = new Map<string, Promise<void>>();
  /** Output bytes shown and not yet acknowledged, by stream. */
  private readonly unacked = new Map<number, number>();
  private ackTimer?: ReturnType<typeof setTimeout>;

  constructor(link: HubChannelHost, readyTimeoutMs: number, answerTimeoutMs: number) {
    super(link, '/api/v1/term');
    this.readyTimeoutMs = readyTimeoutMs;
    this.answerTimeoutMs = answerTimeoutMs;
  }

  /** Follows machine m, resolving once its terminal core serves. Passive
   * (reading: the home list's layouts, a terminal page's machine), the Hub
   * starts no terminal core for it and it rejects with `no_core` while none
   * runs (docs/features/22-terminal-protocol.md); otherwise (a terminal to
   * attach) the Hub brings the core up, also for a machine followed
   * passively until then. */
  ready(m: string, passive = false): Promise<void> {
    if (this.dead) return Promise.reject(new LinkLostError('terminal channel closed'));
    let entry = this.machines.get(m);
    if (entry && !passive && entry.passive) {
      entry.passive = false;
      if (entry.kind === 'error' && entry.code === NO_CORE) {
        entry = { kind: 'pending', passive: false, waiters: new Set() };
        this.machines.set(m, entry);
      }
      this.sendSub(m, entry, false);
    }
    if (entry?.kind === 'ready') return Promise.resolve();
    if (entry?.kind === 'error') return Promise.reject(new HubOpError(entry.code));
    if (!entry) {
      entry = { kind: 'pending', passive, waiters: new Set() };
      this.machines.set(m, entry);
      this.sendSub(m, entry, passive);
    }
    const pending = entry;
    const waiter = createTimedWaiter<void>(
      this.readyTimeoutMs,
      () => new HubOpError('unavailable', `machine ${m}: its terminal core did not get ready`),
      () => pending.waiters.delete(waiter),
    );
    pending.waiters.add(waiter);
    return waiter.promise;
  }

  private sendSub(m: string, entry: MachineBackendState, passive: boolean): void {
    void this.send(JSON.stringify(passive ? { t: 'sub', m, passive: true } : { t: 'sub', m })).catch((e: Error) => {
      if (this.machines.get(m) === entry && entry.kind === 'pending') {
        this.machines.delete(m);
        for (const w of [...entry.waiters]) w.reject(e);
      }
    });
  }

  /** Stops following machine m (its terminals' events); its streams stay. */
  unwatch(m: string): Promise<unknown> {
    const entry = this.machines.get(m);
    if (!entry) return Promise.resolve({});
    this.machines.delete(m);
    if (entry.kind === 'pending') {
      const err = new HubOpError('unwatched', `machine ${m} is no longer followed`);
      for (const w of [...entry.waiters]) w.reject(err);
    }
    return this.send(JSON.stringify({ t: 'unsub', m }))
      .then(() => ({}))
      .catch(() => ({}));
  }

  call(m: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.dead) return Promise.reject(new LinkLostError('terminal channel closed'));
    const rid = ++this.rid;
    const promise = this.calls.add(rid, this.answerTimeoutMs, () => new LinkLostError('no answer to call in time'));
    this.send(JSON.stringify({ t: 'call', m, method, params, rid })).catch((e: Error) => {
      this.calls.reject(rid, e);
    });
    return promise;
  }

  /** Attaches a terminal: cols × rows sets its size, 0 × 0 leaves it as it
   * is (docs/features/22-terminal-protocol.md); history lines come above
   * the screen in the first paint. */
  attach(
    m: string,
    terminal: string,
    cols: number,
    rows: number,
    history: number,
    sync?: TerminalSync,
    display?: Display,
  ): Promise<unknown> {
    if (this.dead) return Promise.reject(new LinkLostError('terminal channel closed'));
    const slot = key(m, terminal);
    const existing = this.attachments.getSlot(slot);
    if (existing) return existing.ready;
    const entry = this.attachments.beginPreparing(slot, {
      machine: m,
      terminal,
      requestedCols: cols,
      requestedRows: rows,
      tail: Promise.resolve(),
    });
    this.ready(m).then(
      async () => {
        while (this.draining.has(slot)) await this.draining.get(slot);
        if (!this.attachments.isPreparing(entry)) return;
        const rid = ++this.rid;
        if (!this.attachments.dispatch(entry, rid, this.answerTimeoutMs, () => new LinkLostError('no answer to attach in time'))) {
          return;
        }
        this.send(JSON.stringify({ t: 'attach', rid, m, terminal, cols, rows, sync, display, ...(history > 0 ? { history } : {}) })).catch(
          (e: Error) => {
            this.attachments.failByEntry(entry, e);
          },
        );
      },
      (e: unknown) => {
        this.attachments.failByEntry(entry, e instanceof Error ? e : new Error(String(e)));
      },
    );
    return entry.ready;
  }

  private resolveEntry(m: string, terminal: string, s?: number): TermAttachment | undefined {
    if (s !== undefined) {
      const entry = this.attachments.getByBinding(s);
      if (!entry || entry.meta.machine !== m || entry.meta.terminal !== terminal) return undefined;
      return entry;
    }
    return this.attachments.getSlot(key(m, terminal));
  }

  private enqueue<T>(m: string, terminal: string, s: number | undefined, work: (stream: number) => Promise<T>): Promise<T> {
    const entry = this.resolveEntry(m, terminal, s);
    if (!entry) {
      return Promise.reject(
        new HubOpError(
          'not_attached',
          s !== undefined ? `terminal ${terminal} stream ${s} is not subscribed` : `terminal ${terminal} is not subscribed`,
        ),
      );
    }
    const bound = entry.phase.kind === 'attached' ? entry.phase.binding : undefined;
    const prev = entry.meta.tail;
    const next = prev.then(async () => {
      const stream = bound !== undefined ? bound : (await entry.ready).stream;
      if (entry.phase.kind === 'detached' && entry.phase.reason !== 'local') {
        throw new HubOpError('not_attached', `terminal ${terminal} is not subscribed`);
      }
      return work(stream);
    });
    entry.meta.tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  /** Types bytes (or text, as UTF-8) into the terminal's stream. */
  input(m: string, terminal: string, data: string | Uint8Array, s?: number): Promise<unknown> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    // Inputs of a terminal serialize on its attachment tail so they go out in
    // order and strictly ahead of a local detach.
    return this.enqueue(m, terminal, s, (stream) =>
      this.send(encodeFrame(stream, FrameKind.Data, bytes)).then(() => ({ sent: bytes.byteLength })),
    );
  }

  /** The terminal's own answers to its program (device attributes, cursor
   * reports) on stream s, which the terminal core takes as automatic input. */
  answer(s: number, bytes: Uint8Array): Promise<unknown> {
    if (!this.attachments.getByBinding(s)) return Promise.resolve({});
    return this.send(encodeFrame(s, FrameKind.Automatic, bytes)).then(() => ({}));
  }

  facts(s: number, display: Display): Promise<unknown> {
    if (!this.attachments.getByBinding(s)) return Promise.resolve({});
    return this.send(JSON.stringify({ t: 'facts', s, display })).then(() => ({}));
  }

  resize(m: string, terminal: string, cols: number, rows: number, s?: number): Promise<unknown> {
    return this.enqueue(m, terminal, s, (stream) => this.send(JSON.stringify({ t: 'resize', s: stream, cols, rows })).then(() => ({})));
  }

  focus(m: string, terminal: string, focused: boolean, s?: number): Promise<unknown> {
    return this.enqueue(m, terminal, s, (stream) => this.send(JSON.stringify({ t: 'focus', s: stream, focused })).then(() => ({})));
  }

  detach(m: string, terminal: string, s?: number): Promise<unknown> {
    const slot = key(m, terminal);
    let detached: DetachedAttachment<TermAttachmentMeta, number, number, TermAttachResult> | undefined;
    if (s !== undefined) {
      const entry = this.attachments.getByBinding(s);
      if (!entry || entry.meta.machine !== m || entry.meta.terminal !== terminal) return Promise.resolve({});
      detached = this.attachments.detachEntry(entry, new HubOpError('detached', 'unsubscribed'));
    } else {
      detached = this.attachments.detachSlot(slot, new HubOpError('detached', 'unsubscribed'));
    }
    if (!detached || detached.binding === undefined) return Promise.resolve({});
    const stream = detached.binding;
    const entry = detached.entry;
    this.unacked.delete(stream);
    const drain = entry.meta.tail.then(async () => {
      if (this.dead) return;
      await this.send(JSON.stringify({ t: 'focus', s: stream, focused: false })).catch(() => {});
      if (this.dead) return;
      await this.send(JSON.stringify({ t: 'detach', s: stream })).catch(() => {});
    });
    entry.meta.tail = drain;
    this.draining.set(slot, drain);
    void drain.finally(() => {
      if (this.draining.get(slot) === drain) this.draining.delete(slot);
    });
    return drain.then(() => ({}));
  }

  protected receive(data: string | Uint8Array): void {
    if (typeof data !== 'string') {
      this.output(data);
      return;
    }
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (m.t) {
      case 'backend': {
        const id = typeof m.m === 'string' ? m.m : '';
        const entry = this.machines.get(id);
        // That no core runs is told only to a passive subscription: one that
        // brings the core up now heard it before it was made one.
        if (entry && !entry.passive && m.state === 'error' && m.code === NO_CORE) return;
        if (entry) {
          const state = typeof m.state === 'string' ? m.state : '';
          const code = typeof m.code === 'string' ? m.code : '';
          if (state === 'ready') {
            if (entry.kind === 'pending') for (const w of [...entry.waiters]) w.resolve();
            this.machines.set(id, { kind: 'ready', passive: entry.passive });
          } else if (state === 'error') {
            const errCode = code || 'unavailable';
            if (entry.kind === 'pending') for (const w of [...entry.waiters]) w.reject(new HubOpError(errCode));
            this.machines.set(id, { kind: 'error', code: errCode, passive: entry.passive });
          } else if (entry.kind !== 'pending') {
            this.machines.set(id, { kind: 'pending', passive: entry.passive, waiters: new Set() });
          }
        }
        if (id) this.link.emit('terminal.update', { machineId: id, msg: m });
        return;
      }
      case 'snapshot':
      case 'event': {
        const id = typeof m.m === 'string' ? m.m : '';
        if (id) this.link.emit('terminal.update', { machineId: id, msg: m });
        return;
      }
      case 'res': {
        const rid = typeof m.rid === 'number' ? m.rid : -1;
        const err = m.error as { kind?: unknown; message?: unknown } | undefined;
        if (this.attachments.hasRequest(rid)) {
          this.attachments.failByRequest(rid, err ? termError(err) : new HubOpError('protocol', 'attach answered without a stream'));
          return;
        }
        if (err) this.calls.reject(rid, termError(err));
        else this.calls.resolve(rid, m.result);
        return;
      }
      case 'attached': {
        const rid = typeof m.rid === 'number' ? m.rid : -1;
        const err = m.error as { kind?: unknown; message?: unknown } | undefined;
        if (err) {
          this.attachments.failByRequest(rid, termError(err));
          return;
        }
        if (typeof m.s !== 'number') {
          this.attachments.failByRequest(rid, new HubOpError('protocol', 'attach answered without a stream'));
          return;
        }
        const s = m.s;
        const confirmed = this.attachments.confirmByRequest(rid, s, (meta) => ({
          stream: s,
          cols: typeof m.cols === 'number' && m.cols > 0 ? m.cols : meta.requestedCols,
          rows: typeof m.rows === 'number' && m.rows > 0 ? m.rows : meta.requestedRows,
        }));
        if (!confirmed) {
          // Late attach after timeout, local detach, or re-attach: release an unowned stream on the Hub.
          if (!this.attachments.getByBinding(s)) void this.send(JSON.stringify({ t: 'detach', s })).catch(() => {});
          return;
        }
        const { entry } = confirmed;
        // Stream is already bound before emitting so frames in the same read find it.
        this.link.emit('terminal.attached', {
          ...(typeof m.epoch === 'string' ? { epoch: m.epoch } : {}),
          machineId: entry.meta.machine,
          terminal: entry.meta.terminal,
          s,
          ...(typeof m.cols === 'number' ? { cols: m.cols } : {}),
          ...(typeof m.rows === 'number' ? { rows: m.rows } : {}),
        });
        if (entry.phase.kind === 'attached') {
          void this.send(JSON.stringify({ t: 'focus', s, focused: true })).catch(() => {});
        }
        return;
      }
      case 'closed': {
        const s = typeof m.s === 'number' ? m.s : -1;
        const evicted = this.attachments.evictByBinding(s);
        if (!evicted) return;
        this.unacked.delete(s);
        this.link.emit('session.notice', {
          kind: 'terminal.closed',
          machineId: evicted.entry.meta.machine,
          terminal: evicted.entry.meta.terminal,
          s,
          reason: m.reason,
          ...(typeof m.exit_code === 'number' ? { exitCode: m.exit_code } : {}),
        });
        return;
      }
    }
  }

  /** A binary frame [stream u32 LE][kind u8][payload]: output goes to the
   * stream's view as it came, which acknowledges it once drawn (ack), so
   * the terminal core sends as fast as the phone draws. */
  private output(f: Uint8Array): void {
    const frame = decodeFrame(f);
    if (!frame) return;
    const { stream: s, kind, payload } = frame;
    const entry = this.attachments.getByBinding(s);
    if (!entry) return;
    const grid = frameGrid(frame);
    if (grid) {
      this.link.emit('terminal.resize', { machineId: entry.meta.machine, terminal: entry.meta.terminal, s, ...grid });
      return;
    }
    if (!isSyncKind(kind) && (kind !== FrameKind.Data || payload.byteLength === 0)) return;
    this.link.emit('terminal.output', {
      ...(isSyncKind(kind) ? { kind } : {}),
      machineId: entry.meta.machine,
      terminal: entry.meta.terminal,
      s,
      data: payload,
    });
  }

  /** Acknowledges n bytes of stream s drawn, with the frame's others. */
  ack(s: number, n: number): void {
    if (!this.attachments.getByBinding(s) || !(n > 0)) return;
    const total = (this.unacked.get(s) ?? 0) + n;
    this.unacked.set(s, total);
    if (total >= ACK_MAX_BYTES) {
      this.flushAcks();
      return;
    }
    this.ackTimer ??= setTimeout(() => this.flushAcks(), ACK_FRAME_MS);
  }

  private flushAcks(): void {
    if (this.ackTimer !== undefined) clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    const due = [...this.unacked];
    this.unacked.clear();
    for (const [s, n] of due) {
      if (this.attachments.getByBinding(s)) void this.send(creditFrame(s, n)).catch(() => {});
    }
  }

  protected closedByHub(reason: string): void {
    if (this.dead) return;
    const lost = this.teardown(reason);
    for (const { entry, previousPhase } of lost) {
      if (previousPhase === 'attached') {
        this.link.emit('session.notice', {
          kind: 'terminal.closed',
          machineId: entry.meta.machine,
          terminal: entry.meta.terminal,
          reason: CHANNEL_CLOSED,
        });
      }
    }
    this.link.emit('session.notice', { kind: 'terminal.channelClosed', reason });
  }

  fail(reason: string, cause?: Error): void {
    this.teardown(reason, cause);
  }

  private teardown(reason: string, cause?: Error): DetachedAttachment<TermAttachmentMeta, number, number, TermAttachResult>[] {
    if (this.dead) return [];
    this.markDead();
    if (this.ackTimer !== undefined) clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    this.unacked.clear();
    this.draining.clear();
    const err = cause ?? new LinkLostError(`terminal channel closed: ${reason}`);
    this.calls.rejectAll(err);
    for (const entry of this.machines.values()) {
      if (entry.kind === 'pending') for (const w of [...entry.waiters]) w.reject(err);
    }
    this.machines.clear();
    return this.attachments.closeAll(err);
  }
}

// ---- Chat channel ----

/** chatproto.AFTER_ALL (backend/shared/proto/chatproto, which needs Node):
 * an attach after every sequence number a chat reaches, which replays none
 * of its stored events (the hub's handoff attaches so too). */
export const AFTER_ALL = Number.MAX_SAFE_INTEGER;
/** How long a chat attached only for commands stays attached once its last
 * command was answered. */
export const COMMAND_SUB_IDLE_MS = 30_000;

/** Where a view's subscription starts: after a sequence number (from), or
 * cold, the last tail stored events or a window around a sequence number. */
export interface ChatWindow {
  readonly from?: number;
  readonly tail?: number;
  readonly around?: number;
}

/** One of the channel's subscriptions to a chat. */
interface ChatSubMeta {
  /** The channel's id of it. */
  readonly sub: string;
  readonly machine: string;
  readonly chat: string;
  /** The client's name of a view's subscription, which its events and its
   * end are told with; none for one that only carries commands or is draining. */
  ref?: string;
  /** Demoted from a view subscription while in-flight commands settle;
   * detaches immediately once pending reaches 0. */
  draining?: boolean;
  /** Its commands whose ack has not come. */
  pending: number;
  idle?: ReturnType<typeof setTimeout>;
}

type ChatAttachment = AttachmentEntry<ChatSubMeta, string, string, Record<string, unknown>>;

const viewSlot = (ref: string) => `v\u0000${ref}`;
const commandSlot = (machine: string, chat: string) => `c\u0000${machine}\u0000${chat}`;
const drainingSlot = (sub: string) => `d\u0000${sub}`;

/** One `/api/p/chat/ws` channel: the chats it attached, the permissions they
 * ask and its commands' acks.
 *
 * A view attaches a chat under a name of its own (ref) from where it wants
 * it (ChatWindow); its subscription's events and end are told with that
 * name. A command goes on a subscription of its chat the channel has; a chat
 * it has none of is attached after every stored event (AFTER_ALL), so a
 * command replays nothing of the chat, and that subscription ends
 * COMMAND_SUB_IDLE_MS after its last command was answered. */
export class ChatChannel extends JsonChannel {
  private readonly answerTimeoutMs: number;
  private next = 0;
  private readonly attachments = new AttachmentTable<ChatSubMeta, string, string, Record<string, unknown>>((entry) => {
    if (entry.meta.idle !== undefined) {
      clearTimeout(entry.meta.idle);
      entry.meta.idle = undefined;
    }
  });
  private readonly acks = new PendingRequests<string, unknown>();
  private readonly options = new ChannelPermissions();

  constructor(link: HubChannelHost, answerTimeoutMs: number) {
    super(link, '/api/p/chat/ws');
    this.answerTimeoutMs = answerTimeoutMs;
  }

  private id(prefix: string): string {
    return `${prefix}${++this.next}`;
  }

  /** Attaches a chat for a view named ref (by default, one per chat) from
   * where it asks; resolves with the attach's answer. */
  subscribe(machine: string, chat: string, at: ChatWindow = {}, ref = key(machine, chat)): Promise<unknown> {
    if (this.dead) return Promise.reject(new LinkLostError('chat channel closed'));
    const slot = viewSlot(ref);
    const prev = this.attachments.getSlot(slot);
    if (prev) return prev.ready;
    const msg: Record<string, unknown> = {};
    if (at.from && at.from > 0) msg.from = at.from;
    else {
      if (at.tail) msg.tail = at.tail;
      if (at.around) msg.around = at.around;
    }
    return this.open(slot, machine, chat, msg, ref).ready;
  }

  /** Ends the view's subscription named ref (by default, the chat's).
   * When commands are still awaiting ack on this subscription, detaches only
   * the view identity and moves the entry to a unique draining slot so a
   * returning view opens a fresh subscription while in-flight commands settle. */
  unsubscribe(machine: string, chat: string, ref = key(machine, chat)): Promise<unknown> {
    const slot = viewSlot(ref);
    const entry = this.attachments.getSlot(slot);
    if (!entry) return Promise.resolve({});
    if (entry.meta.pending > 0) {
      entry.meta.ref = undefined;
      entry.meta.draining = true;
      this.attachments.moveSlot(slot, drainingSlot(entry.meta.sub));
      return Promise.resolve({});
    }
    return this.end(entry);
  }

  private open(slot: string, machine: string, chat: string, msg: Record<string, unknown>, ref?: string): ChatAttachment {
    const sub = this.id('s');
    const meta: ChatSubMeta = { sub, machine, chat, ...(ref !== undefined ? { ref } : {}), pending: 0 };
    const entry = this.attachments.beginAwaiting(
      slot,
      sub,
      meta,
      this.answerTimeoutMs,
      () => new HubOpError('timeout', `chat ${chat} did not attach in time`),
    );
    this.send(JSON.stringify({ op: 'attach', sub, m: machine, chat, ...msg })).catch((e: Error) => {
      this.attachments.failByEntry(entry, e);
    });
    return entry;
  }

  private end(entry: ChatAttachment): Promise<unknown> {
    const detached = this.attachments.detachEntry(entry, new HubOpError('detached', 'unsubscribed'));
    if (!detached) return Promise.resolve({});
    return this.send(JSON.stringify({ op: 'detach', sub: entry.meta.sub }))
      .then(() => ({}))
      .catch(() => ({}));
  }

  /** The subscription a command of the chat goes on: one the channel has
   * (the hub takes a command on any of the chat's), else one attached for
   * commands only, which replays nothing. */
  private commandSub(machine: string, chat: string): ChatAttachment {
    const existing = this.attachments.findActive((e) => !e.meta.draining && e.meta.machine === machine && e.meta.chat === chat);
    if (existing) return existing;
    return this.open(commandSlot(machine, chat), machine, chat, { from: AFTER_ALL });
  }

  /** A subscription only commands use ends once none was sent for a while;
   * a demoted draining view subscription detaches immediately on drain. */
  private idle(entry: ChatAttachment): void {
    const meta = entry.meta;
    if (meta.ref !== undefined || meta.pending > 0 || !this.attachments.isActive(entry)) return;
    if (meta.draining) {
      void this.end(entry);
      return;
    }
    if (meta.idle !== undefined) clearTimeout(meta.idle);
    meta.idle = setTimeout(() => {
      meta.idle = undefined;
      if (meta.pending === 0 && this.attachments.isActive(entry)) void this.end(entry);
    }, COMMAND_SUB_IDLE_MS);
  }

  /** The permission command answering request: an explicit optionId if given,
   * else its allow option, or its reject option (none: the permission is
   * cancelled); cancelled cancels it. */
  permissionAnswer(
    machine: string,
    chat: string,
    request: string,
    allow: boolean,
    explicitOptionId?: string,
    cancelled = false,
  ): Record<string, unknown> {
    const known = this.options.get(machine, chat, request);
    const decision = allow ? 'approve' : 'deny';
    if (known === null) throw new HubOpError('no_option', 'Permission already settled');
    if (cancelled) return { op: 'permission', request, cancelled: true };
    if (explicitOptionId !== undefined) {
      // An inbox answer can come from chat.read without a live subscription.
      // Preserve that exact id. If the channel has evidence, it must agree.
      if (!explicitOptionId || (known && optionDecision(known, explicitOptionId) !== decision))
        throw new HubOpError('no_option', 'Permission choice changed');
      return { op: 'permission', request, option: explicitOptionId };
    }
    const option = preferredOption(known ?? [], decision);
    if (option) return { op: 'permission', request, option };
    if (allow) throw new HubOpError('no_option', `permission ${request} is not waiting, or offers no allow option`);
    return { op: 'permission', request, cancelled: true };
  }

  /** Sends a command on a subscription of the chat (attaching one first,
   * which replays nothing), and resolves with its ack. */
  command(machine: string, chat: string, cmd: (id: string) => Record<string, unknown>): Promise<unknown> {
    if (this.dead) return Promise.reject(new LinkLostError('chat channel closed'));
    const id = this.id('c');
    const entry = this.commandSub(machine, chat);
    if (entry.meta.idle !== undefined) {
      clearTimeout(entry.meta.idle);
      entry.meta.idle = undefined;
    }
    entry.meta.pending++;
    const done = () => {
      entry.meta.pending--;
      this.idle(entry);
    };
    return entry.ready
      .then(() => {
        if (this.dead) throw new LinkLostError('chat channel closed');
        const body = cmd(id);
        const promise = this.acks.add(id, this.answerTimeoutMs, () => new LinkLostError(`command ${id} was not answered in time`));
        this.send(JSON.stringify({ op: 'command', id, m: machine, chat, cmd: body })).catch((e: Error) => {
          this.acks.reject(id, e);
        });
        return promise;
      })
      .finally(done);
  }

  protected receive(data: string | Uint8Array): void {
    if (typeof data !== 'string') return;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    const sub = typeof m.sub === 'string' ? m.sub : '';
    switch (m.t) {
      case 'attached': {
        const reply: Record<string, unknown> = {
          chat: m.chat ?? null,
          first: m.first ?? 0,
          ...(typeof m.replayFrom === 'number' ? { replayFrom: m.replayFrom } : {}),
          ...(typeof m.replayTo === 'number' ? { replayTo: m.replayTo } : {}),
          ...(m.hasLater === true ? { hasLater: true } : {}),
          ...(Array.isArray(m.queued) && m.queued.length > 0 ? { queued: m.queued } : {}),
        };
        const confirmed = this.attachments.confirmByRequest(sub, sub, () => reply);
        if (!confirmed) {
          // Late attach after timeout, local detach, or re-attach: release an unowned sub on the Hub.
          if (sub && !this.attachments.getByBinding(sub)) void this.send(JSON.stringify({ op: 'detach', sub })).catch(() => {});
          return;
        }
        const { entry } = confirmed;
        // A view hears it before the events that follow it.
        if (entry.meta.ref !== undefined) {
          this.link.emit('chat.attached', {
            machineId: entry.meta.machine,
            chatId: entry.meta.chat,
            ref: entry.meta.ref,
            ...reply,
          });
        }
        return;
      }
      case 'event': {
        const entry = this.attachments.getByBinding(sub);
        if (entry && m.ev && typeof m.ev === 'object') this.event(entry.meta, m.ev as Record<string, unknown>);
        return;
      }
      case 'detached': {
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        const code = typeof err?.code === 'string' ? err.code : 'detached';
        const message = typeof err?.message === 'string' ? err.message : undefined;
        const evicted = this.attachments.evictByRequestOrBinding(sub, new HubOpError(code, message));
        if (evicted?.entry.meta.ref !== undefined) {
          this.link.emit('session.notice', {
            kind: 'chat.detached',
            machineId: evicted.entry.meta.machine,
            chatId: evicted.entry.meta.chat,
            ref: evicted.entry.meta.ref,
            code,
          });
        }
        return;
      }
      case 'ack': {
        const id = typeof m.id === 'string' ? m.id : '';
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        if (!err) {
          this.acks.resolve(id, {});
          return;
        }
        const code = typeof err.code === 'string' ? err.code : 'error';
        const msg = typeof err.message === 'string' ? err.message : undefined;
        this.acks.reject(id, uncertainChatAck(code) ? new LinkLostError(msg ?? code) : new HubOpError(code, msg));
        return;
      }
    }
  }

  private event(meta: ChatSubMeta, ev: Record<string, unknown>): void {
    this.options.observe(meta.machine, meta.chat, ev);
    this.link.emit('chat.event', {
      machineId: meta.machine,
      chatId: meta.chat,
      ...(meta.ref !== undefined ? { ref: meta.ref } : {}),
      ev,
    });
  }

  protected closedByHub(reason: string): void {
    if (this.dead) return;
    const lost = this.teardown(reason);
    for (const { entry } of lost) {
      if (entry.meta.ref !== undefined) {
        this.link.emit('session.notice', {
          kind: 'chat.detached',
          machineId: entry.meta.machine,
          chatId: entry.meta.chat,
          ref: entry.meta.ref,
          code: CHANNEL_CLOSED,
        });
      }
    }
  }

  fail(reason: string, cause?: Error): void {
    this.teardown(reason, cause);
  }

  private teardown(reason: string, cause?: Error): DetachedAttachment<ChatSubMeta, string, string, Record<string, unknown>>[] {
    if (this.dead) return [];
    this.markDead();
    const err = cause ?? new LinkLostError(`chat channel closed: ${reason}`);
    this.acks.rejectAll(err);
    this.options.clear();
    return this.attachments.closeAll(err);
  }
}
