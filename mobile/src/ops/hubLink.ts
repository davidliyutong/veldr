// The mobile operation set v1 (PLAN.md §8.4) on a Hub: each operation is a
// request or a message on one of the Hub's own routes, carried by the
// phone's hublink session (`../transport/hublink.ts`, `../transport/bridge.ts`).
// The Hub serves them as it serves the desktop, behind its guards, and the
// paired device's class `mobile` admits only the attention, chat, machine
// discovery and terminal operations (`backend/kernel/access`): a route outside
// them is refused `device_class_denied` there, whatever the phone sends.
//
//   machines.list        GET  /api/machines (read-only machine discovery)
//   inbox.list           GET  /api/p/chat/states (the chats' states of every machine)
//   inbox.subscribe      /ws: machines, chat states (inbox.update) and terminal agents (agent.update)
//   inbox.markSeen       POST /api/m/{m}/p/chat/seen?chat=&seq=
//   chat.list            GET  /api/m/{m}/p/chat/chats
//   chat.read            GET  /api/m/{m}/p/chat/events?chat=&after=|before=&limit=
//   chat.subscribe       /api/p/chat/ws attach: events as chat.event (plus chat.message / chat.approval)
//   chat.unsubscribe     /api/p/chat/ws detach
//   chat.send            /api/p/chat/ws command prompt
//   chat.approve, .deny  /api/p/chat/ws command permission with the chosen or matching allow/reject option
//   chat.answer          /api/p/chat/ws command answer for a pending agent question
//   chat.cancel          /api/p/chat/ws command cancel to stop an active turn
//   terminal.layout      /api/v1/term sub, call doc.get { name: 'layout' }
//   terminal.list        /api/v1/term sub, call terminal.list (also streams snapshot/event as terminal.update)
//   terminal.subscribe   /api/v1/term attach: output as terminal.output, resize frames as terminal.resize
//   terminal.input       /api/v1/term binary input frame of the attached stream
//   terminal.resize      /api/v1/term resize
//   terminal.focus       /api/v1/term focus (marks a finished terminal agent seen)
//   terminal.unsubscribe /api/v1/term detach
//
// An operation either resolves with its result, or rejects with HubOpError
// (the Hub refused it: it was not carried out) or LinkLostError (the session
// ended, or the Hub could not say: it may have been carried out).

import { APP_SLUG } from '../brand.ts';
import { BridgeError, hubHost, hublinkChannel, hublinkRequest, type HublinkChannel } from '../transport/bridge.ts';
import type { MobileHublinkSession } from '../transport/hublink.ts';
import { MOBILE_OP_SET_VERSION, type MobileAllowedOp } from './allowlist.ts';

export type MobileOpEventName =
  | 'machines.update'
  | 'inbox.update'
  | 'agent.update'
  | 'chat.event'
  | 'chat.message'
  | 'chat.approval'
  | 'terminal.update'
  | 'terminal.output'
  | 'terminal.resize'
  | 'session.notice';

export interface MobileOpEvent {
  readonly v: typeof MOBILE_OP_SET_VERSION;
  readonly event: MobileOpEventName;
  readonly data: Record<string, unknown>;
}

/** What carries mobile operations to a Hub (HubOpsLink; a fake in tests). */
export interface MobileOpLink {
  /** Carries out op. Operations on one terminal or one chat reach the Hub in
   * the order they were executed. */
  execute(op: MobileAllowedOp, params: Readonly<Record<string, unknown>>): Promise<unknown>;
  onEvent(fn: (ev: MobileOpEvent) => void): void;
  onClose(fn: (reason: string) => void): void;
  close(reason?: string): void;
}

/** The Hub refused an operation: it was not carried out. */
export class HubOpError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message?: string, status?: number) {
    super(message || code);
    this.name = 'HubOpError';
    this.code = code;
    this.status = status;
  }
}

/** The outcome of an operation is unknown: the session ended before the
 * Hub answered, or the Hub says the answer was lost. */
export class LinkLostError extends Error {
  readonly code = 'outcome_unknown' as const;

  constructor(message: string) {
    super(message);
    this.name = 'LinkLostError';
  }
}

export interface HubOpsLinkOptions {
  /** The paired Hub's id (its virtual host on the session). */
  readonly hubId: string;
  readonly slug?: string;
  /** How long a terminal operation waits for the machine's terminal core. */
  readonly readyTimeoutMs?: number;
  /** How long a terminal call or a chat command waits for its answer. */
  readonly answerTimeoutMs?: number;
}

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_ANSWER_TIMEOUT_MS = 30_000;

/** Binary frame kinds of the terminal protocol. */
const FRAME_DATA = 0;
const FRAME_RESIZE = 3;

const LAYOUT_DOCUMENT = 'layout';

type Params = Readonly<Record<string, unknown>>;

function str(p: Params, key: string): string {
  const v = p[key];
  if (typeof v !== 'string' || v === '') throw new HubOpError('usage', `${key}: a non-empty string`);
  return v;
}

function optStr(p: Params, key: string): string | undefined {
  const v = p[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new HubOpError('usage', `${key}: a string`);
  return v;
}

function optInt(p: Params, key: string, min: number, max: number): number | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new HubOpError('usage', `${key}: an integer ${min}..${max}`);
  return v;
}

const seg = (s: string) => encodeURIComponent(s);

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

/** Carries the mobile operation set over a paired Hub's hublink session. */
export class HubOpsLink implements MobileOpLink {
  private readonly session: MobileHublinkSession;
  private readonly host: string;
  private readonly readyTimeoutMs: number;
  private readonly answerTimeoutMs: number;
  private readonly eventFns = new Set<(ev: MobileOpEvent) => void>();
  private readonly closeFns = new Set<(reason: string) => void>();
  private closedReason: string | null = null;
  private term?: TermChannel;
  private chat?: ChatChannel;
  private inbox?: HublinkChannel;

  constructor(session: MobileHublinkSession, opts: HubOpsLinkOptions) {
    this.session = session;
    this.host = hubHost(opts.hubId, opts.slug ?? APP_SLUG);
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.answerTimeoutMs = opts.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;
    session.onClose((reason) => this.lost(reason));
  }

  onEvent(fn: (ev: MobileOpEvent) => void): void {
    this.eventFns.add(fn);
  }

  onClose(fn: (reason: string) => void): void {
    if (this.closedReason !== null) {
      const r = this.closedReason;
      queueMicrotask(() => fn(r));
      return;
    }
    this.closeFns.add(fn);
  }

  close(reason = 'closed'): void {
    this.session.close(reason);
    this.lost(reason);
  }

  execute(op: MobileAllowedOp, params: Params): Promise<unknown> {
    if (this.closedReason !== null) return Promise.reject(new LinkLostError(`session closed: ${this.closedReason}`));
    try {
      return this.dispatch(op, params);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private dispatch(op: MobileAllowedOp, p: Params): Promise<unknown> {
    switch (op) {
      case 'machines.list':
        return this.request('GET', '/api/machines');
      case 'inbox.list':
        return this.request('GET', '/api/p/chat/states');
      case 'inbox.subscribe':
        return this.subscribeInbox();
      case 'inbox.markSeen': {
        const seq = optInt(p, 'seq', 1, Number.MAX_SAFE_INTEGER);
        if (seq === undefined) throw new HubOpError('usage', 'seq: the chat sequence number seen');
        return this.request('POST', `/api/m/${seg(str(p, 'machineId'))}/p/chat/seen?chat=${seg(str(p, 'chatId'))}&seq=${seq}`);
      }
      case 'chat.list':
        return this.request('GET', `/api/m/${seg(str(p, 'machineId'))}/p/chat/chats`);
      case 'chat.read': {
        const before = optInt(p, 'before', 1, Number.MAX_SAFE_INTEGER);
        const after = before === undefined ? (optInt(p, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0) : undefined;
        const limit = optInt(p, 'limit', 1, 10_000);
        const q = before !== undefined ? `before=${before}` : `after=${after}`;
        return this.request(
          'GET',
          `/api/m/${seg(str(p, 'machineId'))}/p/chat/events?chat=${seg(str(p, 'chatId'))}&${q}${limit !== undefined ? `&limit=${limit}` : ''}`,
        );
      }
      case 'chat.subscribe':
        return this.chatChannel().subscribe(
          str(p, 'machineId'),
          str(p, 'chatId'),
          optInt(p, 'from', 0, Number.MAX_SAFE_INTEGER) ?? 0,
          optInt(p, 'tail', 1, 1000),
        );
      case 'chat.unsubscribe':
        return this.chatChannel().unsubscribe(str(p, 'machineId'), str(p, 'chatId'));
      case 'chat.send': {
        const text = str(p, 'text');
        const clientId = optStr(p, 'clientId');
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), (id) => ({
          op: 'prompt',
          content: [{ type: 'text', text }],
          clientId: clientId ?? id,
        }));
      }
      case 'chat.approve':
      case 'chat.deny': {
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        const request = str(p, 'approvalId');
        const explicitOptionId = optStr(p, 'optionId');
        const ch = this.chatChannel();
        return ch.command(m, chat, () => ch.permissionAnswer(m, chat, request, op === 'chat.approve', explicitOptionId));
      }
      case 'chat.answer': {
        const m = str(p, 'machineId');
        const chat = str(p, 'chatId');
        const request = str(p, 'questionId');
        const cancelled = p.cancelled === true;
        const rawAnswers = p.answers;
        if (!cancelled && (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers))) {
          throw new HubOpError('usage', 'answers: a map of question id to selected answers');
        }
        return this.chatChannel().command(m, chat, () =>
          cancelled ? { op: 'answer', request, cancelled: true } : { op: 'answer', request, answers: rawAnswers },
        );
      }
      case 'chat.cancel':
        return this.chatChannel().command(str(p, 'machineId'), str(p, 'chatId'), () => ({ op: 'cancel' }));
      case 'terminal.layout': {
        const m = str(p, 'machineId');
        const t = this.termChannel();
        return t.ready(m).then(() => t.call(m, 'doc.get', { name: LAYOUT_DOCUMENT }));
      }
      case 'terminal.list': {
        const m = str(p, 'machineId');
        const t = this.termChannel();
        return t.ready(m).then(() => t.call(m, 'terminal.list', {}));
      }
      case 'terminal.subscribe':
        return this.termChannel().attach(
          str(p, 'machineId'),
          str(p, 'terminal'),
          optInt(p, 'cols', 1, 1000) ?? 80,
          optInt(p, 'rows', 1, 1000) ?? 24,
          optInt(p, 'history', 0, 5000) ?? 500,
        );
      case 'terminal.input':
        return this.termChannel().input(str(p, 'machineId'), str(p, 'terminal'), str(p, 'data'));
      case 'terminal.resize': {
        const cols = optInt(p, 'cols', 1, 1000);
        const rows = optInt(p, 'rows', 1, 1000);
        if (cols === undefined || rows === undefined) throw new HubOpError('usage', 'cols and rows');
        return this.termChannel().resize(str(p, 'machineId'), str(p, 'terminal'), cols, rows);
      }
      case 'terminal.focus':
        return this.termChannel().focus(str(p, 'machineId'), str(p, 'terminal'), p.focused !== false);
      case 'terminal.unsubscribe':
        return this.termChannel().detach(str(p, 'machineId'), str(p, 'terminal'));
    }
  }

  // ---- requests ----

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    let res;
    try {
      res = await hublinkRequest(this.session.mux, this.host, { method, path, ...(body !== undefined ? { body } : {}) });
    } catch (e) {
      if (e instanceof BridgeError && e.code === 'too_large') throw new HubOpError('too_large', e.message);
      throw new LinkLostError(e instanceof Error ? e.message : String(e));
    }
    const data = res.json();
    if (res.status >= 200 && res.status < 300) return data;
    const err = (data && typeof data === 'object' ? data : {}) as { error?: unknown; message?: unknown };
    throw new HubOpError(
      typeof err.error === 'string' ? err.error : `http_${res.status}`,
      typeof err.message === 'string' ? err.message : undefined,
      res.status,
    );
  }

  // ---- channels ----

  /** Opens a WebSocket route of the Hub, resolving once the Hub accepted it. */
  openChannel(path: string, onMessage: (data: string | Uint8Array) => void, onClose: (reason: string) => void): Promise<HublinkChannel> {
    return new Promise((resolve, reject) => {
      let opened = false;
      const ch = hublinkChannel(this.session.mux, this.host, path, {
        open: () => {
          opened = true;
          resolve(ch);
        },
        message: onMessage,
        close: (code, reason) => {
          if (!opened) {
            // The Hub refused the route: "refused <status> <code>".
            const m = /^refused (\d+)(?: (\S+))?/.exec(reason);
            if (m) reject(new HubOpError(m[2] ?? `http_${m[1]}`, reason, Number(m[1])));
            else reject(new LinkLostError(reason || `channel closed (${code})`));
            return;
          }
          onClose(reason || `channel closed (${code})`);
        },
      });
    });
  }

  private subscribeInbox(): Promise<unknown> {
    if (this.inbox && this.inbox.state !== 'closed') return Promise.resolve({ subscribed: true });
    return this.openChannel(
      '/ws',
      (data) => {
        if (typeof data !== 'string') return;
        let m: { t?: unknown; plugin?: unknown; m?: unknown; data?: unknown; list?: unknown; state?: unknown };
        try {
          m = JSON.parse(data) as typeof m;
        } catch {
          return;
        }
        if (m.t === 'machines' && Array.isArray(m.list)) {
          this.emit('machines.update', { full: true, list: m.list });
          return;
        }
        if (m.t === 'machine' && m.state && typeof m.state === 'object') {
          this.emit('machines.update', { full: false, state: m.state });
          return;
        }
        if (m.t === 'plugin' && m.plugin === 'chat' && m.data && typeof m.data === 'object') {
          this.emit('inbox.update', { machineId: m.m, ...(m.data as Record<string, unknown>) });
          return;
        }
        if (m.t === 'agent' && typeof m.m === 'string' && m.data && typeof m.data === 'object') {
          this.emit('agent.update', { machineId: m.m, ...(m.data as Record<string, unknown>) });
        }
      },
      () => {
        this.inbox = undefined;
      },
    ).then((ch) => {
      this.inbox = ch;
      return { subscribed: true };
    });
  }

  private termChannel(): TermChannel {
    if (!this.term || this.term.dead) {
      this.term = new TermChannel(this, this.readyTimeoutMs, this.answerTimeoutMs);
    }
    return this.term;
  }

  private chatChannel(): ChatChannel {
    if (!this.chat || this.chat.dead) {
      this.chat = new ChatChannel(this, this.answerTimeoutMs);
    }
    return this.chat;
  }

  emit(event: MobileOpEventName, data: Record<string, unknown>): void {
    const ev: MobileOpEvent = { v: MOBILE_OP_SET_VERSION, event, data };
    for (const fn of [...this.eventFns]) fn(ev);
  }

  private lost(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    this.term?.fail(reason);
    this.chat?.fail(reason);
    const list = [...this.closeFns];
    this.closeFns.clear();
    for (const fn of list) fn(reason);
  }
}

/** A channel whose messages are JSON text, opened on first use; what is sent
 * before it opened waits for it, in order. */
abstract class JsonChannel {
  dead = false;
  protected readonly link: HubOpsLink;
  private ch?: HublinkChannel;
  private readonly opening: Promise<HublinkChannel>;

  constructor(link: HubOpsLink, path: string) {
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

  /** Sends a message once the channel is open; rejects when it is not
   * sent. */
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
class TermChannel extends JsonChannel {
  private readonly readyTimeoutMs: number;
  private readonly answerTimeoutMs: number;
  private rid = 0;
  private readonly calls = new Map<number, Waiter<unknown>>();
  private readonly machines = new Map<string, { state: string; code: string; waiters: Set<Waiter<void>> }>();
  private readonly streams = new Map<number, { machine: string; terminal: string; decoder: TextDecoder }>();
  private readonly byTerminal = new Map<string, Promise<number>>();

  constructor(link: HubOpsLink, readyTimeoutMs: number, answerTimeoutMs: number) {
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
class ChatChannel extends JsonChannel {
  private readonly answerTimeoutMs: number;
  private next = 0;
  private readonly subs = new Map<string, { sub: string; machine: string; chat: string; attached: Promise<unknown> }>();
  private readonly bySub = new Map<string, { machine: string; chat: string }>();
  private readonly attaching = new Map<string, Waiter<unknown>>();
  private readonly acks = new Map<string, Waiter<unknown>>();
  private readonly options = new Map<string, readonly PermissionOption[]>();

  constructor(link: HubOpsLink, answerTimeoutMs: number) {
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
