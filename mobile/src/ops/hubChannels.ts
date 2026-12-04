// Terminal (`/api/v1/term`) and Chat (`/api/p/chat/ws`) WebSocket channel implementations
// carried over a Mobile hublink session.
import type { HublinkChannel } from '../transport/bridge.ts';
import { HubOpError, LinkLostError, type MobileOpEventName } from './hubTypes.ts';

/** Binary frame kinds of the terminal protocol. */
const FRAME_DATA = 0;
const FRAME_RESIZE = 3;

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
      (reason) => this.fail(reason),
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
  private readonly machines = new Map<string, { state: string; code: string; waiters: Set<Waiter<void>> }>();
  private readonly streams = new Map<number, { machine: string; terminal: string; decoder: TextDecoder }>();
  private readonly byTerminal = new Map<string, Promise<number>>();

  constructor(link: HubChannelHost, readyTimeoutMs: number, answerTimeoutMs: number) {
    super(link, '/api/v1/term');
    this.readyTimeoutMs = readyTimeoutMs;
    this.answerTimeoutMs = answerTimeoutMs;
  }

  /** Follows machine m, resolving once its terminal core serves. */
  ready(m: string): Promise<void> {
    let entry = this.machines.get(m);
    if (entry?.state === 'ready') return Promise.resolve();
    if (entry?.state === 'error') return Promise.reject(new HubOpError(entry.code || 'unavailable'));
    if (!entry) {
      entry = { state: 'pending', code: '', waiters: new Set() };
      this.machines.set(m, entry);
      void this.send(JSON.stringify({ t: 'sub', m })).catch(() => {});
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

  private ask(msg: Record<string, unknown>): Promise<unknown> {
    const rid = ++this.rid;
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

  attach(m: string, terminal: string, cols: number, rows: number, history: number): Promise<unknown> {
    const key = `${m}\u0000${terminal}`;
    const prev = this.byTerminal.get(key);
    if (prev) return prev.then((s) => ({ stream: s }));
    let attachedCols = cols;
    let attachedRows = rows;
    const attached = this.ready(m)
      .then(() => this.ask({ t: 'attach', m, terminal, cols, rows, ...(history > 0 ? { history } : {}) }))
      .then((res) => {
        const reply = res as { s?: unknown; cols?: unknown; rows?: unknown };
        const s = reply.s;
        if (typeof s !== 'number') throw new HubOpError('protocol', 'attach answered without a stream');
        if (typeof reply.cols === 'number' && reply.cols > 0) attachedCols = reply.cols;
        if (typeof reply.rows === 'number' && reply.rows > 0) attachedRows = reply.rows;
        this.streams.set(s, { machine: m, terminal, decoder: new TextDecoder() });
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

  input(m: string, terminal: string, data: string): Promise<unknown> {
    const bytes = new TextEncoder().encode(data);
    // Inputs of a terminal wait for the same attach, so they go out in the
    // order they were given.
    return this.stream(m, terminal).then((s) => {
      const frame = new Uint8Array(5 + bytes.byteLength);
      new DataView(frame.buffer).setUint32(0, s, true);
      frame[4] = FRAME_DATA;
      frame.set(bytes, 5);
      return this.send(frame).then(() => ({ sent: bytes.byteLength }));
    });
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
    switch (m.t) {
      case 'backend': {
        const id = typeof m.m === 'string' ? m.m : '';
        const entry = this.machines.get(id);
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
        this.byTerminal.delete(`${st.machine}\u0000${st.terminal}`);
        this.link.emit('session.notice', { kind: 'terminal.closed', machineId: st.machine, terminal: st.terminal, reason: m.reason });
        return;
      }
    }
  }

  /** A binary frame [stream u32 LE][kind u8][payload]: output is shown and
   * acknowledged, so the terminal core goes on sending. */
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
      this.link.emit('terminal.resize', { machineId: st.machine, terminal: st.terminal, cols, rows });
      return;
    }
    if (kind !== FRAME_DATA) return;
    const chunk = st.decoder.decode(payload, { stream: true });
    if (payload.byteLength > 0) void this.send(JSON.stringify({ t: 'ack', s, n: payload.byteLength })).catch(() => {});
    if (chunk) this.link.emit('terminal.output', { machineId: st.machine, terminal: st.terminal, chunk });
  }

  fail(reason: string, cause?: Error): void {
    if (this.dead) return;
    this.markDead();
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

/** One `/api/p/chat/ws` channel: the chats it attached, the permissions they
 * ask and its commands' acks. */
export class ChatChannel extends JsonChannel {
  private readonly answerTimeoutMs: number;
  private next = 0;
  private readonly subs = new Map<string, { sub: string; machine: string; chat: string; attached: Promise<unknown> }>();
  private readonly bySub = new Map<string, { machine: string; chat: string }>();
  private readonly attaching = new Map<string, Waiter<unknown>>();
  private readonly acks = new Map<string, Waiter<unknown>>();
  private readonly options = new Map<string, readonly PermissionOption[]>();

  constructor(link: HubChannelHost, answerTimeoutMs: number) {
    super(link, '/api/p/chat/ws');
    this.answerTimeoutMs = answerTimeoutMs;
  }

  private id(prefix: string): string {
    return `${prefix}${++this.next}`;
  }

  subscribe(machine: string, chat: string, from: number, tail?: number): Promise<unknown> {
    const key = `${machine}\u0000${chat}`;
    const prev = this.subs.get(key);
    if (prev) return prev.attached;
    const sub = this.id('s');
    const attached = new Promise<unknown>((resolve, reject) => {
      const w: Waiter<unknown> = { resolve, reject };
      w.timer = setTimeout(() => {
        this.attaching.delete(sub);
        reject(new HubOpError('timeout', `chat ${chat} did not attach in time`));
      }, this.answerTimeoutMs);
      this.attaching.set(sub, w);
    });
    this.subs.set(key, { sub, machine, chat, attached });
    this.bySub.set(sub, { machine, chat });
    attached.catch(() => {
      if (this.subs.get(key)?.sub === sub) this.subs.delete(key);
      this.bySub.delete(sub);
    });
    const msg: Record<string, unknown> = { op: 'attach', sub, m: machine, chat, from };
    if (tail !== undefined && from === 0) msg.tail = tail;
    this.send(JSON.stringify(msg)).catch((e: Error) => {
      const w = this.attaching.get(sub);
      this.attaching.delete(sub);
      settle(w, (x) => x.reject(e));
    });
    return attached;
  }

  unsubscribe(machine: string, chat: string): Promise<unknown> {
    const key = `${machine}\u0000${chat}`;
    const prev = this.subs.get(key);
    if (!prev) return Promise.resolve({});
    this.subs.delete(key);
    this.bySub.delete(prev.sub);
    const w = this.attaching.get(prev.sub);
    if (w) {
      this.attaching.delete(prev.sub);
      settle(w, (x) => x.reject(new HubOpError('detached', 'unsubscribed')));
    }
    return this.send(JSON.stringify({ op: 'detach', sub: prev.sub }))
      .then(() => ({}))
      .catch(() => ({}));
  }

  /** The permission command answering request: an explicit optionId if given,
   * else its allow option, or its reject option (none: the permission is cancelled). */
  permissionAnswer(machine: string, chat: string, request: string, allow: boolean, explicitOptionId?: string): Record<string, unknown> {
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

  /** Sends a command on the chat's subscription (attaching it first), and
   * resolves with its ack. */
  command(machine: string, chat: string, cmd: (id: string) => Record<string, unknown>): Promise<unknown> {
    const id = this.id('c');
    return this.subscribe(machine, chat, 0).then(() => {
      const body = cmd(id);
      const p = new Promise<unknown>((resolve, reject) => {
        const w: Waiter<unknown> = { resolve, reject };
        w.timer = setTimeout(() => {
          this.acks.delete(id);
          reject(new LinkLostError(`command ${id} was not answered in time`));
        }, this.answerTimeoutMs);
        this.acks.set(id, w);
      });
      this.send(JSON.stringify({ op: 'command', id, m: machine, chat, cmd: body })).catch((e: Error) => {
        const w = this.acks.get(id);
        this.acks.delete(id);
        settle(w, (x) => x.reject(e));
      });
      return p;
    });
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
        const w = this.attaching.get(sub);
        this.attaching.delete(sub);
        settle(w, (x) =>
          x.resolve({
            chat: m.chat ?? null,
            first: m.first ?? 0,
            ...(typeof m.replayFrom === 'number' ? { replayFrom: m.replayFrom } : {}),
            ...(typeof m.replayTo === 'number' ? { replayTo: m.replayTo } : {}),
            ...(m.hasLater === true ? { hasLater: true } : {}),
          }),
        );
        return;
      }
      case 'event': {
        const at = this.bySub.get(sub);
        if (at && m.ev && typeof m.ev === 'object') this.event(at.machine, at.chat, m.ev as Record<string, unknown>);
        return;
      }
      case 'detached': {
        const at = this.bySub.get(sub);
        this.bySub.delete(sub);
        if (at) this.subs.delete(`${at.machine}\u0000${at.chat}`);
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        const code = typeof err?.code === 'string' ? err.code : 'detached';
        const w = this.attaching.get(sub);
        this.attaching.delete(sub);
        settle(w, (x) => x.reject(new HubOpError(code, typeof err?.message === 'string' ? err.message : undefined)));
        if (at) this.link.emit('session.notice', { kind: 'chat.detached', machineId: at.machine, chatId: at.chat, code });
        return;
      }
      case 'ack': {
        const id = typeof m.id === 'string' ? m.id : '';
        const w = this.acks.get(id);
        this.acks.delete(id);
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        if (!err) {
          settle(w, (x) => x.resolve({}));
          return;
        }
        const code = typeof err.code === 'string' ? err.code : 'error';
        const msg = typeof err.message === 'string' ? err.message : undefined;
        // "lost": the subscription ended before the answer; the command may
        // have been carried out.
        settle(w, (x) => x.reject(code === 'lost' ? new LinkLostError(msg ?? 'lost') : new HubOpError(code, msg)));
        return;
      }
    }
  }

  private event(machine: string, chat: string, ev: Record<string, unknown>): void {
    const id = typeof ev.id === 'string' ? ev.id : '';
    // Keep options map up-to-date before notifying listeners so approve/deny works immediately.
    if (ev.t === 'permission') {
      const opts = Array.isArray(ev.options)
        ? (ev.options as unknown[]).filter(
            (o): o is PermissionOption =>
              !!o && typeof (o as PermissionOption).optionId === 'string' && typeof (o as PermissionOption).kind === 'string',
          )
        : [];
      this.options.set(`${machine}\u0000${chat}\u0000${id}`, opts);
      this.link.emit('chat.event', { machineId: machine, chatId: chat, ev });
      this.link.emit('chat.approval', {
        machineId: machine,
        chatId: chat,
        approvalId: id,
        kind: ev.kind,
        toolCall: ev.toolCall,
        options: opts,
      });
      return;
    }
    if (ev.t === 'permission_done') {
      this.options.delete(`${machine}\u0000${chat}\u0000${id}`);
      this.link.emit('chat.event', { machineId: machine, chatId: chat, ev });
      this.link.emit('chat.approval', { machineId: machine, chatId: chat, approvalId: id, done: true, outcome: ev.outcome });
      return;
    }
    this.link.emit('chat.event', { machineId: machine, chatId: chat, ev });
    if (ev.t === 'update') {
      const u = ev.update as { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } } | undefined;
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
        this.link.emit('chat.message', {
          machineId: machine,
          chatId: chat,
          role: 'agent',
          text: u.content.text,
          item: ev.item,
          live: ev.live === true,
          seq: typeof ev.seq === 'number' ? ev.seq : undefined,
        });
      }
    }
  }

  fail(reason: string, cause?: Error): void {
    if (this.dead) return;
    this.markDead();
    const err = cause ?? new LinkLostError(`chat channel closed: ${reason}`);
    for (const w of this.attaching.values()) settle(w, (x) => x.reject(err));
    for (const w of this.acks.values()) settle(w, (x) => x.reject(err));
    this.attaching.clear();
    this.acks.clear();
    this.subs.clear();
    this.bySub.clear();
    this.options.clear();
  }
}
