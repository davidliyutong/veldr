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
import type { HublinkChannel } from '../transport/bridge.ts';
import { HubOpError, LinkLostError, type MobileOpEventName } from './hubTypes.ts';

/** Binary frame kinds of the terminal protocol. */
const FRAME_DATA = 0;
const FRAME_RESIZE = 3;
const FRAME_AUTOMATIC = 6;

/** Output is acknowledged once per frame (the hub takes an ack of several
 * output frames' bytes at once, docs/features/22): what a stream's view drew
 * within ACK_FRAME_MS is acknowledged together, or at once past
 * ACK_MAX_BYTES so the program never waits on the phone's frames. */
export const ACK_FRAME_MS = 16;
export const ACK_MAX_BYTES = 64 << 10;

/** The code of what a channel the Hub ended carried. */
export const CHANNEL_CLOSED = 'channel_closed';

/** The terminal protocol's code for a machine on which no terminal core
 * runs, told to a passive subscription (backend/features/terminals). */
export const NO_CORE = 'no_core';

export interface HubChannelHost {
  openChannel(path: string, onMessage: (data: string | Uint8Array) => void, onClose: (reason: string) => void): Promise<HublinkChannel>;
  emit(event: MobileOpEventName, data: Record<string, unknown>): void;
}

interface Waiter<T> {
  resolve(v: T): void;
  reject(e: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

function settle<T>(w: Waiter<T> | undefined, fn: (w: Waiter<T>) => void): void {
  if (!w) return;
  if (w.timer !== undefined) clearTimeout(w.timer);
  fn(w);
}

/** A channel whose messages are JSON text, opened on first use; what is sent
 * before it opened waits for it, in order. */
abstract class JsonChannel {
  dead = false;
  protected readonly link: HubChannelHost;
  private ch?: HublinkChannel;
  private readonly opening: Promise<HublinkChannel>;

  constructor(link: HubChannelHost, path: string) {
    this.link = link;
    this.opening = link.openChannel(
      path,
      (data) => this.receive(data),
      (reason) => this.closedByHub(reason),
    );
    this.opening.then(
      (ch) => {
        this.ch = ch;
      },
      (e: Error) => this.fail(e.message, e),
    );
  }

  /** Sends a message once the channel is open; rejects when it is not sent. */
  protected send(msg: string | Uint8Array): Promise<void> {
    if (this.dead) return Promise.reject(new LinkLostError('channel closed'));
    if (this.ch) return this.ch.send(msg) ? Promise.resolve() : Promise.reject(new LinkLostError('channel closed'));
    return this.opening.then((ch) => {
      if (!ch.send(msg)) throw new LinkLostError('channel closed');
    });
  }

  protected abstract receive(data: string | Uint8Array): void;

  /** Ends the channel: everything waiting fails. */
  abstract fail(reason: string, cause?: Error): void;

  /** The channel ended while the session may go on: what it carried is
   * told lost (the session's own end tells nothing, `HubOpsLink.emit`),
   * then everything waiting fails. */
  protected abstract closedByHub(reason: string): void;

  protected markDead(): void {
    this.dead = true;
    if (this.ch && this.ch.state !== 'closed') this.ch.close(1000, '');
  }
}

/** One `/api/v1/term` channel: the machines it follows, its calls and the
 * terminals it attached. */
export class TermChannel extends JsonChannel {
  private readonly readyTimeoutMs: number;
  private readonly answerTimeoutMs: number;
  private rid = 0;
  private readonly calls = new Map<number, Waiter<unknown>>();
  /** The machines followed: their backends' state, and whether the phone
   * follows one only while its terminal core runs (passive). */
  private readonly machines = new Map<string, { state: string; code: string; passive: boolean; waiters: Set<Waiter<void>> }>();
  private readonly streams = new Map<number, { machine: string; terminal: string }>();
  private readonly byTerminal = new Map<string, Promise<number>>();
  /** Attaches waiting for their answer, by rid: a stream is known from the
   * answer on, before the frames that follow it. */
  private readonly attaching = new Map<number, { machine: string; terminal: string }>();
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
    let entry = this.machines.get(m);
    if (entry && !passive && entry.passive) {
      entry.passive = false;
      if (entry.state === 'error' && entry.code === NO_CORE) {
        entry.state = 'pending';
        entry.code = '';
      }
      void this.send(JSON.stringify({ t: 'sub', m })).catch(() => {});
    }
    if (entry?.state === 'ready') return Promise.resolve();
    if (entry?.state === 'error') return Promise.reject(new HubOpError(entry.code || 'unavailable'));
    if (!entry) {
      entry = { state: 'pending', code: '', passive, waiters: new Set() };
      this.machines.set(m, entry);
      void this.send(JSON.stringify(passive ? { t: 'sub', m, passive: true } : { t: 'sub', m })).catch(() => {});
    }
    const waiters = entry.waiters;
    return new Promise<void>((resolve, reject) => {
      const w: Waiter<void> = { resolve, reject };
      w.timer = setTimeout(() => {
        waiters.delete(w);
        reject(new HubOpError('unavailable', `machine ${m}: its terminal core did not get ready`));
      }, this.readyTimeoutMs);
      waiters.add(w);
    });
  }

  /** Stops following machine m (its terminals' events); its streams stay. */
  unwatch(m: string): Promise<unknown> {
    const entry = this.machines.get(m);
    if (!entry) return Promise.resolve({});
    this.machines.delete(m);
    for (const w of entry.waiters) settle(w, (x) => x.reject(new HubOpError('unwatched', `machine ${m} is no longer followed`)));
    return this.send(JSON.stringify({ t: 'unsub', m }))
      .then(() => ({}))
      .catch(() => ({}));
  }

  private ask(msg: Record<string, unknown>, rid = ++this.rid): Promise<unknown> {
    const p = new Promise<unknown>((resolve, reject) => {
      const w: Waiter<unknown> = { resolve, reject };
      w.timer = setTimeout(() => {
        this.calls.delete(rid);
        reject(new LinkLostError(`no answer to ${String(msg.t)} in time`));
      }, this.answerTimeoutMs);
      this.calls.set(rid, w);
    });
    this.send(JSON.stringify({ ...msg, rid })).catch((e: Error) => {
      const w = this.calls.get(rid);
      this.calls.delete(rid);
      settle(w, (x) => x.reject(e));
    });
    return p;
  }

  call(m: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.ask({ t: 'call', m, method, params });
  }

  /** Attaches a terminal: cols × rows sets its size, 0 × 0 leaves it as it
   * is (docs/features/22-terminal-protocol.md); history lines come above
   * the screen in the first paint. */
  attach(m: string, terminal: string, cols: number, rows: number, history: number): Promise<unknown> {
    const key = `${m}\u0000${terminal}`;
    const prev = this.byTerminal.get(key);
    if (prev) return prev.then((s) => ({ stream: s }));
    let attachedCols = cols;
    let attachedRows = rows;
    const attached = this.ready(m)
      .then(() => {
        const rid = ++this.rid;
        this.attaching.set(rid, { machine: m, terminal });
        return this.ask({ t: 'attach', m, terminal, cols, rows, ...(history > 0 ? { history } : {}) }, rid).finally(() =>
          this.attaching.delete(rid),
        );
      })
      .then((res) => {
        const reply = res as { s?: unknown; cols?: unknown; rows?: unknown };
        const s = reply.s;
        if (typeof s !== 'number') throw new HubOpError('protocol', 'attach answered without a stream');
        if (typeof reply.cols === 'number' && reply.cols > 0) attachedCols = reply.cols;
        if (typeof reply.rows === 'number' && reply.rows > 0) attachedRows = reply.rows;
        void this.send(JSON.stringify({ t: 'focus', s, focused: true })).catch(() => {});
        return s;
      });
    this.byTerminal.set(key, attached);
    attached.catch(() => {
      if (this.byTerminal.get(key) === attached) this.byTerminal.delete(key);
    });
    return attached.then((s) => ({ stream: s, cols: attachedCols, rows: attachedRows }));
  }

  private stream(m: string, terminal: string): Promise<number> {
    const s = this.byTerminal.get(`${m}\u0000${terminal}`);
    return s ?? Promise.reject(new HubOpError('not_attached', `terminal ${terminal} is not subscribed`));
  }

  /** A binary frame of kind for stream s. */
  private frame(s: number, kind: number, bytes: Uint8Array): Uint8Array {
    const frame = new Uint8Array(5 + bytes.byteLength);
    new DataView(frame.buffer).setUint32(0, s, true);
    frame[4] = kind;
    frame.set(bytes, 5);
    return frame;
  }

  /** Types bytes (or text, as UTF-8) into the terminal's stream. */
  input(m: string, terminal: string, data: string | Uint8Array): Promise<unknown> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    // Inputs of a terminal wait for the same attach, so they go out in the
    // order they were given.
    return this.stream(m, terminal).then((s) => this.send(this.frame(s, FRAME_DATA, bytes)).then(() => ({ sent: bytes.byteLength })));
  }

  /** The terminal's own answers to its program (device attributes, cursor
   * reports) on stream s, which the terminal core takes as automatic input. */
  answer(s: number, bytes: Uint8Array): Promise<unknown> {
    if (!this.streams.has(s)) return Promise.resolve({});
    return this.send(this.frame(s, FRAME_AUTOMATIC, bytes)).then(() => ({}));
  }

  resize(m: string, terminal: string, cols: number, rows: number): Promise<unknown> {
    return this.stream(m, terminal).then((s) => this.send(JSON.stringify({ t: 'resize', s, cols, rows })).then(() => ({})));
  }

  focus(m: string, terminal: string, focused: boolean): Promise<unknown> {
    return this.stream(m, terminal).then((s) => this.send(JSON.stringify({ t: 'focus', s, focused })).then(() => ({})));
  }

  detach(m: string, terminal: string): Promise<unknown> {
    const key = `${m}\u0000${terminal}`;
    const s = this.byTerminal.get(key);
    if (!s) return Promise.resolve({});
    this.byTerminal.delete(key);
    return s.then((id) => {
      this.streams.delete(id);
      this.unacked.delete(id);
      void this.send(JSON.stringify({ t: 'focus', s: id, focused: false })).catch(() => {});
      return this.send(JSON.stringify({ t: 'detach', s: id })).then(() => ({}));
    });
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
    if (m.t === 'attached') this.attachedStream(m);
    switch (m.t) {
      case 'backend': {
        const id = typeof m.m === 'string' ? m.m : '';
        const entry = this.machines.get(id);
        // That no core runs is told only to a passive subscription: one that
        // brings the core up now heard it before it was made one.
        if (entry && !entry.passive && m.state === 'error' && m.code === NO_CORE) return;
        if (entry) {
          entry.state = typeof m.state === 'string' ? m.state : '';
          entry.code = typeof m.code === 'string' ? m.code : '';
          if (entry.state === 'ready' || entry.state === 'error') {
            for (const w of [...entry.waiters])
              settle(w, (x) => (entry.state === 'ready' ? x.resolve() : x.reject(new HubOpError(entry.code || 'unavailable'))));
            entry.waiters.clear();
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
      case 'res':
      case 'attached': {
        const rid = typeof m.rid === 'number' ? m.rid : -1;
        const w = this.calls.get(rid);
        this.calls.delete(rid);
        const err = m.error as { kind?: unknown; message?: unknown } | undefined;
        settle(w, (x) =>
          err
            ? x.reject(
                new HubOpError(
                  typeof err.kind === 'string' ? err.kind : 'error',
                  typeof err.message === 'string' ? err.message : undefined,
                ),
              )
            : x.resolve(m.t === 'res' ? m.result : m),
        );
        return;
      }
      case 'closed': {
        const s = typeof m.s === 'number' ? m.s : -1;
        const st = this.streams.get(s);
        if (!st) return;
        this.streams.delete(s);
        this.unacked.delete(s);
        this.byTerminal.delete(`${st.machine}\u0000${st.terminal}`);
        this.link.emit('session.notice', {
          kind: 'terminal.closed',
          machineId: st.machine,
          terminal: st.terminal,
          s,
          reason: m.reason,
          ...(typeof m.exit_code === 'number' ? { exitCode: m.exit_code } : {}),
        });
        return;
      }
    }
  }

  /** An attach's answer: its stream is known (and told) before the frames
   * that follow it in the same read; one whose attach was given up meanwhile
   * is detached. */
  private attachedStream(m: Record<string, unknown>): void {
    const rid = typeof m.rid === 'number' ? m.rid : -1;
    const a = this.attaching.get(rid);
    if (!a || typeof m.s !== 'number' || m.error) return;
    this.attaching.delete(rid);
    const s = m.s;
    if (!this.calls.has(rid)) {
      void this.send(JSON.stringify({ t: 'detach', s })).catch(() => {});
      return;
    }
    this.streams.set(s, a);
    this.link.emit('terminal.attached', {
      machineId: a.machine,
      terminal: a.terminal,
      s,
      ...(typeof m.cols === 'number' ? { cols: m.cols } : {}),
      ...(typeof m.rows === 'number' ? { rows: m.rows } : {}),
    });
  }

  /** A binary frame [stream u32 LE][kind u8][payload]: output goes to the
   * stream's view as it came, which acknowledges it once drawn (ack), so
   * the terminal core sends as fast as the phone draws. */
  private output(f: Uint8Array): void {
    if (f.byteLength < 5) return;
    const view = new DataView(f.buffer, f.byteOffset, f.byteLength);
    const s = view.getUint32(0, true);
    const st = this.streams.get(s);
    if (!st) return;
    const kind = f[4];
    const payload = f.subarray(5);
    if (kind === FRAME_RESIZE && payload.byteLength === 4) {
      const cols = payload[0]! | (payload[1]! << 8);
      const rows = payload[2]! | (payload[3]! << 8);
      this.link.emit('terminal.resize', { machineId: st.machine, terminal: st.terminal, s, cols, rows });
      return;
    }
    if (kind !== FRAME_DATA || payload.byteLength === 0) return;
    this.link.emit('terminal.output', { machineId: st.machine, terminal: st.terminal, s, data: payload });
  }

  /** Acknowledges n bytes of stream s drawn, with the frame's others. */
  ack(s: number, n: number): void {
    if (!this.streams.has(s) || !(n > 0)) return;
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
    for (const [s, n] of due) if (this.streams.has(s)) void this.send(JSON.stringify({ t: 'ack', s, n })).catch(() => {});
  }

  protected closedByHub(reason: string): void {
    if (this.dead) return;
    const lost = [...this.streams.values()];
    this.fail(reason);
    for (const st of lost) {
      this.link.emit('session.notice', { kind: 'terminal.closed', machineId: st.machine, terminal: st.terminal, reason: CHANNEL_CLOSED });
    }
    this.link.emit('session.notice', { kind: 'terminal.channelClosed', reason });
  }

  fail(reason: string, cause?: Error): void {
    if (this.dead) return;
    this.markDead();
    if (this.ackTimer !== undefined) clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    this.unacked.clear();
    this.attaching.clear();
    const err = cause ?? new LinkLostError(`terminal channel closed: ${reason}`);
    for (const w of this.calls.values()) settle(w, (x) => x.reject(err));
    this.calls.clear();
    for (const entry of this.machines.values()) for (const w of entry.waiters) settle(w, (x) => x.reject(err));
    this.machines.clear();
    this.streams.clear();
    this.byTerminal.clear();
  }
}

interface PermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind: string;
}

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
interface ChatSub {
  /** The channel's id of it. */
  readonly sub: string;
  readonly machine: string;
  readonly chat: string;
  /** The client's name of a view's subscription, which its events and its
   * end are told with; none for one that only carries commands. */
  readonly ref?: string;
  readonly attached: Promise<unknown>;
  ready: boolean;
  /** Its commands whose ack has not come. */
  pending: number;
  idle?: ReturnType<typeof setTimeout>;
}

const key = (machine: string, chat: string) => `${machine}\u0000${chat}`;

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
  private readonly subs = new Map<string, ChatSub>();
  /** The views' subscriptions by ref. */
  private readonly views = new Map<string, ChatSub>();
  /** The subscriptions only commands use, by chat. */
  private readonly commanders = new Map<string, ChatSub>();
  private readonly attaching = new Map<string, Waiter<unknown>>();
  private readonly acks = new Map<string, { w: Waiter<unknown>; sub: ChatSub }>();
  private readonly options = new Map<string, readonly PermissionOption[]>();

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
    const prev = this.views.get(ref);
    if (prev) return prev.attached;
    const msg: Record<string, unknown> = {};
    if (at.from && at.from > 0) msg.from = at.from;
    else {
      if (at.tail) msg.tail = at.tail;
      if (at.around) msg.around = at.around;
    }
    const s = this.open(machine, chat, msg, ref);
    this.views.set(ref, s);
    return s.attached;
  }

  /** Ends the view's subscription named ref (by default, the chat's). */
  unsubscribe(machine: string, chat: string, ref = key(machine, chat)): Promise<unknown> {
    const s = this.views.get(ref);
    if (!s) return Promise.resolve({});
    return this.end(s);
  }

  private open(machine: string, chat: string, msg: Record<string, unknown>, ref?: string): ChatSub {
    const sub = this.id('s');
    const attached = new Promise<unknown>((resolve, reject) => {
      const w: Waiter<unknown> = { resolve, reject };
      w.timer = setTimeout(() => {
        this.attaching.delete(sub);
        reject(new HubOpError('timeout', `chat ${chat} did not attach in time`));
      }, this.answerTimeoutMs);
      this.attaching.set(sub, w);
    });
    const s: ChatSub = { sub, machine, chat, ...(ref !== undefined ? { ref } : {}), attached, ready: false, pending: 0 };
    this.subs.set(sub, s);
    attached.then(
      () => {
        s.ready = true;
      },
      () => this.forget(s),
    );
    this.send(JSON.stringify({ op: 'attach', sub, m: machine, chat, ...msg })).catch((e: Error) => {
      const w = this.attaching.get(sub);
      this.attaching.delete(sub);
      settle(w, (x) => x.reject(e));
    });
    return s;
  }

  /** Drops s from what the channel has (it ended, or ends). */
  private forget(s: ChatSub): void {
    if (this.subs.get(s.sub) === s) this.subs.delete(s.sub);
    if (s.ref !== undefined && this.views.get(s.ref) === s) this.views.delete(s.ref);
    if (this.commanders.get(key(s.machine, s.chat)) === s) this.commanders.delete(key(s.machine, s.chat));
    if (s.idle !== undefined) clearTimeout(s.idle);
  }

  private end(s: ChatSub): Promise<unknown> {
    this.forget(s);
    const w = this.attaching.get(s.sub);
    if (w) {
      this.attaching.delete(s.sub);
      settle(w, (x) => x.reject(new HubOpError('detached', 'unsubscribed')));
    }
    return this.send(JSON.stringify({ op: 'detach', sub: s.sub }))
      .then(() => ({}))
      .catch(() => ({}));
  }

  /** The subscription a command of the chat goes on: one the channel has
   * (the hub takes a command on any of the chat's), else one attached for
   * commands only, which replays nothing. */
  private commandSub(machine: string, chat: string): ChatSub {
    for (const s of this.subs.values()) if (s.machine === machine && s.chat === chat) return s;
    const s = this.open(machine, chat, { from: AFTER_ALL });
    this.commanders.set(key(machine, chat), s);
    return s;
  }

  /** A subscription only commands use ends once none was sent for a while. */
  private idle(s: ChatSub): void {
    if (s.ref !== undefined || s.pending > 0 || this.commanders.get(key(s.machine, s.chat)) !== s) return;
    if (s.idle !== undefined) clearTimeout(s.idle);
    s.idle = setTimeout(() => {
      s.idle = undefined;
      if (s.pending === 0 && this.commanders.get(key(s.machine, s.chat)) === s) void this.end(s);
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
    if (cancelled) return { op: 'permission', request, cancelled: true };
    const opts = this.options.get(`${machine}\u0000${chat}\u0000${request}`) ?? [];
    if (explicitOptionId) {
      const matched = opts.find((o) => o.optionId === explicitOptionId);
      if (matched || opts.length === 0) return { op: 'permission', request, option: explicitOptionId };
    }
    const pick = (kinds: string[]) => kinds.map((k) => opts.find((o) => o.kind === k)).find((o) => o !== undefined);
    const chosen = allow ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
    if (chosen) return { op: 'permission', request, option: chosen.optionId };
    if (allow) throw new HubOpError('no_option', `permission ${request} is not waiting, or offers no allow option`);
    return { op: 'permission', request, cancelled: true };
  }

  /** Sends a command on a subscription of the chat (attaching one first,
   * which replays nothing), and resolves with its ack. */
  command(machine: string, chat: string, cmd: (id: string) => Record<string, unknown>): Promise<unknown> {
    const id = this.id('c');
    const s = this.commandSub(machine, chat);
    if (s.idle !== undefined) {
      clearTimeout(s.idle);
      s.idle = undefined;
    }
    s.pending++;
    const done = () => {
      s.pending--;
      this.idle(s);
    };
    return s.attached
      .then(() => {
        const body = cmd(id);
        const p = new Promise<unknown>((resolve, reject) => {
          const w: Waiter<unknown> = { resolve, reject };
          w.timer = setTimeout(() => {
            this.acks.delete(id);
            reject(new LinkLostError(`command ${id} was not answered in time`));
          }, this.answerTimeoutMs);
          this.acks.set(id, { w, sub: s });
        });
        this.send(JSON.stringify({ op: 'command', id, m: machine, chat, cmd: body })).catch((e: Error) => {
          const a = this.acks.get(id);
          this.acks.delete(id);
          settle(a?.w, (x) => x.reject(e));
        });
        return p;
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
        const s = this.subs.get(sub);
        const w = this.attaching.get(sub);
        this.attaching.delete(sub);
        const reply = {
          chat: m.chat ?? null,
          first: m.first ?? 0,
          ...(typeof m.replayFrom === 'number' ? { replayFrom: m.replayFrom } : {}),
          ...(typeof m.replayTo === 'number' ? { replayTo: m.replayTo } : {}),
          ...(m.hasLater === true ? { hasLater: true } : {}),
          ...(Array.isArray(m.queued) && m.queued.length > 0 ? { queued: m.queued } : {}),
        };
        // A view hears it before the events that follow it.
        if (s?.ref !== undefined && w) this.link.emit('chat.attached', { machineId: s.machine, chatId: s.chat, ref: s.ref, ...reply });
        settle(w, (x) => x.resolve(reply));
        return;
      }
      case 'event': {
        const s = this.subs.get(sub);
        if (s && m.ev && typeof m.ev === 'object') this.event(s, m.ev as Record<string, unknown>);
        return;
      }
      case 'detached': {
        const s = this.subs.get(sub);
        if (s) this.forget(s);
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        const code = typeof err?.code === 'string' ? err.code : 'detached';
        const w = this.attaching.get(sub);
        this.attaching.delete(sub);
        settle(w, (x) => x.reject(new HubOpError(code, typeof err?.message === 'string' ? err.message : undefined)));
        if (s?.ref !== undefined) {
          this.link.emit('session.notice', { kind: 'chat.detached', machineId: s.machine, chatId: s.chat, ref: s.ref, code });
        }
        return;
      }
      case 'ack': {
        const id = typeof m.id === 'string' ? m.id : '';
        const a = this.acks.get(id);
        this.acks.delete(id);
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        if (!err) {
          settle(a?.w, (x) => x.resolve({}));
          return;
        }
        const code = typeof err.code === 'string' ? err.code : 'error';
        const msg = typeof err.message === 'string' ? err.message : undefined;
        // "lost": the subscription ended before the answer; the command may
        // have been carried out.
        settle(a?.w, (x) => x.reject(code === 'lost' ? new LinkLostError(msg ?? 'lost') : new HubOpError(code, msg)));
        return;
      }
    }
  }

  private event(s: ChatSub, ev: Record<string, unknown>): void {
    const id = typeof ev.id === 'string' ? ev.id : '';
    // The permissions' options, so that an answer names one.
    if (ev.t === 'permission') {
      const opts = Array.isArray(ev.options)
        ? (ev.options as unknown[]).filter(
            (o): o is PermissionOption =>
              !!o && typeof (o as PermissionOption).optionId === 'string' && typeof (o as PermissionOption).kind === 'string',
          )
        : [];
      this.options.set(`${s.machine}\u0000${s.chat}\u0000${id}`, opts);
    } else if (ev.t === 'permission_done') {
      this.options.delete(`${s.machine}\u0000${s.chat}\u0000${id}`);
    }
    this.link.emit('chat.event', { machineId: s.machine, chatId: s.chat, ...(s.ref !== undefined ? { ref: s.ref } : {}), ev });
  }

  protected closedByHub(reason: string): void {
    if (this.dead) return;
    const lost = [...this.views.values()];
    this.fail(reason);
    for (const s of lost) {
      this.link.emit('session.notice', { kind: 'chat.detached', machineId: s.machine, chatId: s.chat, ref: s.ref, code: CHANNEL_CLOSED });
    }
  }

  fail(reason: string, cause?: Error): void {
    if (this.dead) return;
    this.markDead();
    const err = cause ?? new LinkLostError(`chat channel closed: ${reason}`);
    for (const w of this.attaching.values()) settle(w, (x) => x.reject(err));
    for (const a of this.acks.values()) settle(a.w, (x) => x.reject(err));
    for (const s of this.subs.values()) if (s.idle !== undefined) clearTimeout(s.idle);
    this.attaching.clear();
    this.acks.clear();
    this.subs.clear();
    this.views.clear();
    this.commanders.clear();
    this.options.clear();
  }
}
