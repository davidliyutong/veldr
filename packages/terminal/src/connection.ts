import { isSyncKind, type TerminalSync, type Display, type SyncKind } from '@workspace/hub-contract/terminal';
import { decodeFrame, encodeFrame, frameGrid, FrameKind, TermError } from './protocol';
import { SocketCycle, type Attempt } from '@workspace/client-core/retry';

/** What a stream delivers to the pane that attached it, in the order the hub sent it. */
export interface StreamHandler {
  /** Set synchronously before the first checkpoint or resumed delta. */
  synchronized?(epoch: string): void;
  output(data: Uint8Array, kind?: SyncKind): void;
  resized?(cols: number, rows: number): void;
  /** The stream is over: the program's end (exited, killed, ...) or "disconnected". */
  closed(reason: string, exitCode?: number): void;
}

export type { Display };

export interface AttachOptions {
  machine: string;
  terminal: string;
  cols: number;
  rows: number;
  /** Lines above the screen the first paint brings. */
  history?: number;
  observe?: boolean;
  sync?: TerminalSync;
  /** Sent unless observing. */
  display?: Display;
}

/** The part of WebSocket the connection uses, so tests can supply their own. */
export interface Socket {
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
  /** Optional internal PortSocket zero-slice Uint8Array subview delivery mode. */
  setBinaryViewMode?(enabled: boolean): void;
}

const RETRY_MIN_MS = 500;

/** Maximum concurrent in-flight attach requests on one connection (below the
 * hub's MAX_PENDING_ATTACHES = 16 so reconnecting with many mounted terminals
 * drains smoothly instead of bursting into busy errors). */
export const MAX_CONCURRENT_ATTACHES = 8;

type Reply = { reject: (error: unknown) => void } & (
  | { kind: 'call'; resolve: (result: Record<string, unknown>) => void }
  | { kind: 'attach'; handler: StreamHandler; resolve: (stream: number) => void }
);
type AttachWaiter = { resolve: () => void; reject: (e: TermError) => void };

/**
 * A connection to the hub's terminal protocol. It reconnects by itself and
 * subscribes again; streams end with the connection they were opened on and
 * are attached again by their owners.
 */
export class TermConnection {
  /** A text message a store may hold (backend, snapshot, event). */
  onMessage: (msg: Record<string, unknown>) => void = () => {};
  /** The connection came (true) or went (false). */
  onConnection: (up: boolean) => void = () => {};

  private readonly channel: SocketCycle<Socket>;
  private rid = 1;
  private readonly replies = new Map<number, Reply>();
  private readonly streams = new Map<number, StreamHandler>();
  private readonly machines = new Set<string>();
  private attachInFlight = 0;
  private readonly attachQueue: AttachWaiter[] = [];
  /** The page shows the files its terminals ask to open: the hub is told
   * so on each connection (`opens`), and sends `open` then. */
  private opens = false;

  constructor(open: () => Socket) {
    this.channel = new SocketCycle(open, (attempt) => this.bind(attempt), RETRY_MIN_MS, 8000);
  }

  get connected(): boolean {
    return !!this.channel.active;
  }

  start(): void {
    if (this.channel.nextAttempt !== undefined) this.channel.retryNow();
    else this.channel.start();
  }

  private bind(attempt: Attempt<Socket>) {
    const { socket } = attempt;
    socket.binaryType = 'arraybuffer';
    socket.setBinaryViewMode?.(true);
    socket.onopen = () => {
      if (!attempt.opened()) return;
      if (this.opens) this.send({ t: 'opens' });
      for (const m of this.machines) {
        if (!attempt.current()) return;
        this.send({ t: 'sub', m });
      }
      if (attempt.current()) this.onConnection(true);
    };
    socket.onclose = () => {
      const wasUp = this.connected;
      if (attempt.dropped() && wasUp) this.dropped();
    };
    socket.onmessage = (ev) => {
      if (this.channel.active !== attempt) return;
      if (typeof ev.data === 'string') this.text(ev.data);
      else this.binary(ev.data as ArrayBuffer | Uint8Array);
    };
  }

  close(): void {
    const wasUp = this.connected;
    try {
      this.channel.close();
    } finally {
      if (wasUp) this.dropped();
    }
  }

  private dropped(): void {
    const waiting = [...this.replies.values()];
    const queued = this.attachQueue.splice(0);
    const open = [...this.streams.values()];
    this.replies.clear();
    this.streams.clear();
    this.attachInFlight = 0;
    for (const r of waiting) r.reject(new TermError('unavailable'));
    for (const q of queued) q.reject(new TermError('unavailable'));
    for (const s of open) s.closed('disconnected');
    this.onConnection(false);
  }

  private send(msg: Record<string, unknown>): void {
    this.channel.active?.socket.send(JSON.stringify(msg));
  }

  private binary(data: ArrayBuffer | Uint8Array): void {
    const frame = decodeFrame(data);
    const handler = frame && this.streams.get(frame.stream);
    if (!frame || !handler) return;
    if (isSyncKind(frame.kind)) handler.output(frame.payload, frame.kind);
    else if (frame.kind === FrameKind.Data) handler.output(frame.payload);
    else {
      const grid = frameGrid(frame);
      if (grid) handler.resized?.(grid.cols, grid.rows);
    }
  }

  private text(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const rid = typeof msg.rid === 'number' ? msg.rid : 0;
    switch (msg.t) {
      case 'recovered': {
        if (!Array.isArray(msg.viewers)) return;
        // Keep the already authorized data streams. Only subscriptions
        // are idempotent. Never replay a call with a lost reply.
        const pending = [...this.replies.values()];
        this.replies.clear();
        for (const q of this.attachQueue.splice(0)) q.reject(new TermError('unavailable'));
        for (const req of pending) req.reject(new TermError('unavailable'));
        const live = new Set<number>(msg.viewers.filter(Number.isSafeInteger));
        for (const [id, handler] of this.streams) {
          if (live.delete(id)) continue;
          this.streams.delete(id);
          handler.closed('disconnected');
        }
        for (const s of live) this.send({ t: 'detach', s });
        if (this.opens) this.send({ t: 'opens' });
        for (const m of this.machines) this.send({ t: 'sub', m });
        break;
      }
      case 'res':
      case 'attached': {
        const reply = this.replies.get(rid);
        if (!reply) return;
        this.replies.delete(rid);
        const error = msg.error as { kind?: string; message?: string } | undefined;
        if (error) reply.reject(new TermError(error.kind ?? '', error.message ?? ''));
        else if (msg.t === 'attached' && reply.kind === 'attach' && typeof msg.s === 'number') {
          // Register synchronously before the first binary frame.
          this.streams.set(msg.s, reply.handler);
          if (typeof msg.epoch === 'string') reply.handler.synchronized?.(msg.epoch);
          reply.resolve(msg.s);
        } else if (msg.t === 'res' && reply.kind === 'call') reply.resolve((msg.result ?? {}) as Record<string, unknown>);
        else reply.reject(new TermError('unavailable'));
        break;
      }
      case 'closed': {
        const id = msg.s as number;
        const handler = this.streams.get(id);
        this.streams.delete(id);
        handler?.closed(String(msg.reason ?? ''), typeof msg.exit_code === 'number' ? msg.exit_code : undefined);
        break;
      }
      default:
        this.onMessage(msg);
    }
  }

  /** Tells the hub, now and on each connection, that the page shows the
   * files its terminals ask to open (`<slug> open`, the `open` messages). */
  acceptOpens(): void {
    if (this.opens) return;
    this.opens = true;
    this.send({ t: 'opens' });
  }

  subscribe(machine: string): void {
    if (this.machines.has(machine)) return;
    this.machines.add(machine);
    this.send({ t: 'sub', m: machine });
  }

  unsubscribe(machine: string): void {
    if (!this.machines.delete(machine)) return;
    this.send({ t: 'unsub', m: machine });
  }

  private request(msg: Record<string, unknown>, reply: Reply): void {
    const attempt = this.channel.active;
    if (!attempt) return reply.reject(new TermError('unavailable'));
    const rid = this.rid++;
    this.replies.set(rid, reply);
    try {
      attempt.socket.send(JSON.stringify({ ...msg, rid }));
    } catch (error) {
      this.replies.delete(rid);
      reply.reject(error);
    }
  }

  /** Calls a method of the machine's terminal core. */
  call(machine: string, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => this.request({ t: 'call', m: machine, method, params }, { kind: 'call', resolve, reject }));
  }

  /** Attaches to a terminal and resolves with the stream's number. Queues
   * beyond MAX_CONCURRENT_ATTACHES so reconnecting with many mounted terminals
   * never overflows the hub's MAX_PENDING_ATTACHES limit. */
  async attach(o: AttachOptions, handler: StreamHandler): Promise<number> {
    const attempt = this.channel.active;
    if (!attempt) throw new TermError('unavailable');
    if (this.attachInFlight >= MAX_CONCURRENT_ATTACHES) {
      await new Promise<void>((resolve, reject) => {
        this.attachQueue.push({ resolve, reject });
      });
      if (this.channel.active !== attempt) throw new TermError('unavailable');
    } else {
      this.attachInFlight++;
    }
    try {
      return await new Promise<number>((resolve, reject) =>
        this.request(
          {
            t: 'attach',
            m: o.machine,
            terminal: o.terminal,
            cols: o.cols,
            rows: o.rows,
            history: o.history ?? 0,
            observe: o.observe ?? false,
            ...(o.sync ? { sync: o.sync } : {}),
            ...(o.display && !o.observe ? { display: o.display } : {}),
          },
          { kind: 'attach', handler, resolve, reject },
        ),
      );
    } finally {
      if (this.channel.active === attempt) {
        const next = this.attachQueue.shift();
        if (next) next.resolve();
        else this.attachInFlight--;
      }
    }
  }

  write(stream: number, data: Uint8Array, automatic = false): void {
    if (this.streams.has(stream))
      this.channel.active?.socket.send(encodeFrame(stream, automatic ? FrameKind.Automatic : FrameKind.Data, data));
  }

  /** Returns the credit of output bytes the terminal has drawn. */
  ack(stream: number, count: number): void {
    if (count > 0 && this.streams.has(stream)) this.send({ t: 'ack', s: stream, n: count });
  }

  resize(stream: number, cols: number, rows: number): void {
    if (this.streams.has(stream)) this.send({ t: 'resize', s: stream, cols, rows });
  }

  /** Tells the core this viewer's display changed (a theme or font change). */
  facts(stream: number, display: Display): void {
    if (this.streams.has(stream)) this.send({ t: 'facts', s: stream, display });
  }

  focus(stream: number, focused: boolean): void {
    if (this.streams.has(stream)) this.send({ t: 'focus', s: stream, focused });
  }

  detach(stream: number): void {
    if (this.streams.delete(stream)) this.send({ t: 'detach', s: stream });
  }
}
