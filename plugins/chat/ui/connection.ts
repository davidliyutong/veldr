// The page's one WebSocket to the hub's chat plugin (protocol.ts WS_PATH,
// plugins/chat): every chat of every machine this page
// shows goes over it, each as a subscription of its own, and so do their
// commands. It opens with the first subscription or command and closes
// once none is left for IDLE_CLOSE_MS. When it drops it connects again
// (RETRY_MIN_MS, doubling to RETRY_MAX_MS) and attaches every subscription
// again after the last stored event its handler has; the handler hears
// that it attached again (attached with again), so its source can say so
// before the events that follow. A command's promise settles with its ack;
// one sent before the connection dropped (offline), not answered within
// ACK_TIMEOUT_MS (timeout), or whose subscription the hub lost meanwhile
// (lost, offline, not_attached) is refused with CommandError.unsure: it
// was sent, and whether the host took it is not known. One that never left
// the page is refused without it.
//
// What the hub sends is checked member by member: a message that is no
// JSON object, of a type this version does not know or for a subscription
// or command the page does not have is passed over.

import {
  ChatSubscription,
  CLOSED,
  readError,
  uncertainChatAck,
  type AttachedWindow,
  type SubHandler,
  type Subscription,
} from '@workspace/conversation/chatProtocol';
import { CommandError } from '@workspace/conversation/chatSourceCore';
import {
  isChatId,
  isObject,
  MAX_CLIENT_MESSAGE,
  MAX_SUBS,
  MAX_SUBS_PER_MACHINE,
  WS_PATH,
  type ClientMessage,
  type Command,
} from '@workspace/conversation/wire';
import { SocketCycle, type Attempt } from '@workspace/client-core/retry';
import { openChannel } from '@host/channel';

export { CLOSED, CommandError, readError, type AttachedWindow, type SubHandler, type Subscription };

/** The part of WebSocket the connection uses, so tests can supply their own. */
export interface Socket {
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

/** How long a command waits for its ack. */
export const ACK_TIMEOUT_MS = 60_000;
/** How long the connection stays open without subscriptions or commands. */
export const IDLE_CLOSE_MS = 60_000;
/** The waits before connecting again: the first, and the most. */
export const RETRY_MIN_MS = 500;
export const RETRY_MAX_MS = 8_000;

interface Pending {
  resolve(): void;
  reject(e: CommandError): void;
  timer: ReturnType<typeof setTimeout>;
  delivery: { kind: 'queued'; text: string } | { kind: 'sent' };
}

export class ChatConnection {
  /** The connection came (true) or went (false). */
  private readonly listeners = new Set<(up: boolean) => void>();
  private readonly channel: SocketCycle<Socket>;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private readonly subs = new Map<string, ChatSubscription>();
  private readonly pending = new Map<string, Pending>();

  constructor(open: () => Socket) {
    this.channel = new SocketCycle(open, (attempt) => this.bind(attempt), RETRY_MIN_MS, RETRY_MAX_MS);
  }

  /** A connection to the hub that served the page. */
  static toHub(): ChatConnection {
    return new ChatConnection(() => openChannel(WS_PATH) as unknown as Socket);
  }

  get connected(): boolean {
    return !!this.channel.active;
  }

  /** The subscriptions the page has. */
  get size(): number {
    return this.subs.size;
  }

  /** Calls fn when the connection comes (true) or goes (false); returns
   * the stop. */
  onConnection(fn: (up: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Subscribes to a chat's events after handler.from(). Past MAX_SUBS
   * subscriptions, or MAX_SUBS_PER_MACHINE of one machine, it ends at once
   * (too_many). */
  attach(m: string, chat: string, handler: SubHandler): Subscription {
    const id = `s${this.nextId++}`;
    const sub = new ChatSubscription(id, m, chat, handler);
    const subscription: Subscription = { id, detach: () => this.detach(id) };
    const mine = [...this.subs.values()].filter((s) => s.m === m).length;
    if (this.subs.size >= MAX_SUBS || mine >= MAX_SUBS_PER_MACHINE || !isChatId(chat) || this.channel.stopped) {
      const code = this.channel.stopped ? CLOSED : !isChatId(chat) ? 'bad_request' : 'too_many';
      queueMicrotask(() => handler.detached({ code, message: '' }));
      return subscription;
    }
    this.subs.set(id, sub);
    this.busy();
    if (this.channel.active) this.sendAttach(sub, this.channel.active.socket);
    else this.channel.start();
    return subscription;
  }

  /** Sends a command for a chat the page has a subscription to (the hub
   * relays it on that subscription; not_attached without one); resolves
   * once the host took it, rejects with a CommandError otherwise. */
  command(m: string, chat: string, cmd: Command): Promise<void> {
    if (this.channel.stopped) return Promise.reject(new CommandError('offline'));
    const id = `k${this.nextId++}`;
    const msg: ClientMessage = { op: 'command', id, m, chat, cmd };
    const text = JSON.stringify(msg);
    if (text.length > MAX_CLIENT_MESSAGE) return Promise.reject(new CommandError('too_large'));
    this.busy();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          this.settle(
            id,
            p.delivery.kind === 'sent'
              ? new CommandError('timeout', 'no answer', undefined, true)
              : new CommandError('offline', 'not connected'),
          ),
        ACK_TIMEOUT_MS,
      );
      const p: Pending = { resolve, reject, timer, delivery: { kind: 'queued', text } };
      this.pending.set(id, p);
      if (this.channel.active) this.dispatch(id, p, this.channel.active.socket);
      else this.channel.start();
    });
  }

  private dispatch(id: string, p: Pending, socket: Socket) {
    if (p.delivery.kind !== 'queued') return;
    const { text } = p.delivery;
    // A transport may answer or close synchronously in send(). Never
    // retry a dispatched command automatically on the replacement socket.
    p.delivery = { kind: 'sent' };
    try {
      socket.send(text);
    } catch {
      this.settle(id, new CommandError('offline'));
    }
  }

  close(): void {
    if (this.channel.stopped) return;
    this.busy();
    const wasOpen = this.connected;
    this.channel.close();
    this.disconnected(wasOpen);
    for (const sub of [...this.subs.values()]) sub.handler.detached({ code: CLOSED, message: '' });
    this.subs.clear();
  }

  private bind(attempt: Attempt<Socket>) {
    const { socket, current } = attempt;
    socket.onopen = () => {
      if (!attempt.opened()) return;
      for (const sub of this.subs.values()) {
        if (!current()) return;
        this.sendAttach(sub, socket);
      }
      for (const [id, p] of this.pending) {
        if (!current()) return;
        this.dispatch(id, p, socket);
      }
      for (const fn of [...this.listeners]) {
        if (!current()) return;
        fn(true);
      }
      this.idle();
    };
    socket.onclose = () => {
      const wasOpen = this.connected;
      if (!attempt.dropped()) return;
      this.disconnected(wasOpen);
      this.idle();
    };
    socket.onmessage = (ev) => {
      if (this.channel.active === attempt && typeof ev.data === 'string') this.text(ev.data);
    };
  }

  private disconnected(wasOpen: boolean) {
    for (const [id, p] of [...this.pending]) {
      const sent = p.delivery.kind === 'sent';
      if (sent || this.channel.stopped) this.settle(id, new CommandError('offline', 'offline', undefined, sent));
    }
    for (const sub of this.subs.values()) sub.offline();
    if (wasOpen) for (const fn of [...this.listeners]) fn(false);
  }

  private sendAttach(sub: ChatSubscription, socket: Socket): void {
    const request = sub.begin();
    if (request) socket.send(JSON.stringify({ op: 'attach', sub: sub.id, m: sub.m, chat: sub.chat, ...request } satisfies ClientMessage));
  }

  private detach(id: string): void {
    const sub = this.subs.get(id);
    if (!sub) return;
    this.subs.delete(id);
    if (this.channel.active && sub.started)
      this.channel.active.socket.send(JSON.stringify({ op: 'detach', sub: id } satisfies ClientMessage));
    this.idle();
  }

  private settle(id: string, error?: CommandError): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (error) p.reject(error);
    else p.resolve();
    this.idle();
  }

  /** Something uses the connection: it stays. */
  private busy(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** Closes the connection once nothing used it for IDLE_CLOSE_MS. */
  private idle(): void {
    if (this.channel.stopped || this.subs.size || this.pending.size) return;
    if (this.channel.nextAttempt !== undefined) {
      this.busy();
      this.channel.close('idle');
      return;
    }
    if (this.idleTimer !== undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.subs.size || this.pending.size) return;
      const wasOpen = this.connected;
      this.channel.close('idle');
      this.disconnected(wasOpen);
    }, IDLE_CLOSE_MS);
  }

  private text(text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObject(msg)) return;
    const sub = typeof msg.sub === 'string' ? this.subs.get(msg.sub) : undefined;
    switch (msg.t) {
      case 'attached':
        return sub?.attached(msg);
      case 'event':
        return sub?.event(msg.ev);
      case 'detached': {
        if (!sub) return;
        this.subs.delete(sub.id);
        sub.handler.detached(readError(msg.error) ?? { code: 'ended', message: '' });
        this.idle();
        return;
      }
      case 'ack': {
        if (typeof msg.id !== 'string' || this.pending.get(msg.id)?.delivery.kind !== 'sent') return;
        const e = readError(msg.error);
        this.settle(msg.id, e && new CommandError(e.code, e.message, e.stderr, uncertainChatAck(e.code)));
        return;
      }
    }
  }
}

let shared: ChatConnection | undefined;

/** The page's connection, made at its first use. */
export function chatConnection(): ChatConnection {
  shared ??= ChatConnection.toHub();
  return shared;
}

/** Sets the page's connection (tests); the one before is closed. */
export function setChatConnection(c: ChatConnection | undefined) {
  if (shared && shared !== c) shared.close();
  shared = c;
}
