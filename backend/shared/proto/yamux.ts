// yamux: the stream multiplexer between the hub and an agent, speaking the
// wire protocol of hashicorp/yamux v0.1.x (its spec.md) with the same
// semantics: a stream's Close is a half-close (FIN; the closer still reads),
// the first window update rides on SYN/ACK and grows the window to
// maxStreamWindow, pings carry SYN and are answered with ACK. An active
// stream not ACKed within the open timeout or an unanswered keepalive
// closes the session. Node APIs only: it runs under Bun and in Electron.
//
// The sender keeps the data on its way to the peer to what the link needs
// (Session's sending section): a ssh process takes megabytes from its pipe
// before the network carries any, so a transfer's window, sent at once,
// would queue seconds ahead of a terminal's keys on a slow link.
import { Duplex } from 'node:stream';
import {
  getLoadedNativeAddonSync,
  type NativeAddon,
  type NativeTransportProcess,
  type NativeYamuxConfig,
  type NativeYamuxSession,
  type NativeYamuxStream,
} from '#shared/native/index.ts';
import type { MuxStream, NativeSpliceHandoff, StreamMux } from './mux.ts';

const VERSION = 0;
const T_DATA = 0;
const T_WINDOW = 1;
const T_PING = 2;
const T_GOAWAY = 3;
const SYN = 1;
const ACK = 2;
const FIN = 4;
const RST = 8;
const HEADER = 12;
export const INITIAL_WINDOW = 256 * 1024;

const GOAWAY_NORMAL = 0;
const GOAWAY_PROTO = 1;

/** A data frame is an eighth of the budget, within these bounds (the
 * largest is ssh's largest packet): what another stream's frame waits
 * behind, short on a slow link, few on a fast one. */
const MIN_FRAME = 4 * 1024;
const FRAME = 32 * 1024;
/** The delay that data on its way may add to a round trip (LEDBAT's
 * target, RFC 6817, lowered for a terminal's echo). */
const TARGET_QUEUE_MS = 50;
/** Bounds of the data on its way, unconfirmed: the least still moves a
 * frame at a time, the most exceeds the windows of the streams that fill
 * a fast link of long round trips. */
const MIN_BUDGET = 2 * MIN_FRAME;
const INITIAL_BUDGET = 64 * 1024;
const MAX_BUDGET = 32 << 20;
/** What the budget grows by per round trip once a queue was first seen
 * (before, it doubles): the same for both directions, so two sessions'
 * budgets, which see one round trip, even out (AIMD). */
const BUDGET_STEP = 32 * 1024;
/** Probes at once: confirmations come about this often per round trip. */
const PROBES = 4;
/** How long the least round trip seen is remembered (LEDBAT's base
 * history), in buckets of a minute: a longer way after a route changes
 * stops counting as a queue. */
const BASE_BUCKET_MS = 60_000;
const BASE_BUCKETS = 10;

export interface Config {
  /** Default receive window (hashicorp MaxStreamWindowSize) and the largest data frame accepted. */
  maxStreamWindow: number;
  /** Streams waiting to be accepted, and SYNs in flight. */
  acceptBacklog: number;
  /** 0 disables keepalive pings. */
  keepAliveMs: number;
  /** A ping unanswered or a write blocked this long closes the session. */
  writeTimeoutMs: number;
  /** A stream not ACKed this long closes the session; 0 disables. */
  streamOpenTimeoutMs: number;
  /** A half-closed stream is forgotten after this long; 0 disables. */
  streamCloseTimeoutMs: number;
  /** Optional monotonic clock in milliseconds (defaults to performance.now; injectable for tests). */
  now?: () => number;
}

/** The configuration both ends use (agentproto.YamuxConfig). */
export const defaultConfig: Config = {
  maxStreamWindow: 1 << 20,
  acceptBacklog: 512,
  keepAliveMs: 15_000,
  writeTimeoutMs: 30_000,
  streamOpenTimeoutMs: 75_000,
  streamCloseTimeoutMs: 5 * 60_000,
};

export class YamuxError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}
export const errSessionShutdown = () => new YamuxError('session shutdown', 'ESESSIONSHUTDOWN');
const errStreamClosed = () => new YamuxError('stream closed', 'ESTREAMCLOSED');
const errReset = () => new YamuxError('stream reset', 'ECONNRESET');
const errRemoteGoAway = () => new YamuxError('remote end is not accepting connections', 'EREMOTEGOAWAY');

type State = 'init' | 'synSent' | 'synReceived' | 'established' | 'localClose' | 'remoteClose' | 'closed' | 'reset';

function header(type: number, flags: number, id: number, length: number): Buffer {
  const b = Buffer.allocUnsafe(HEADER);
  b.writeUInt8(VERSION, 0);
  b.writeUInt8(type, 1);
  b.writeUInt16BE(flags, 2);
  b.writeUInt32BE(id, 4);
  b.writeUInt32BE(length >>> 0, 8);
  return b;
}

export class Stream extends Duplex {
  state: State;
  private recvWindow = INITIAL_WINDOW;
  private sendWindow = INITIAL_WINDOW;
  /** The window this stream grows to, when larger than the session's. */
  private maxWindow = 0;
  private queue: Buffer[] = [];
  private queued = 0;
  /** Bytes of this stream's frames written and not yet confirmed (Session). */
  unconfirmed = 0;
  private reading = false;
  private sendWaiters: Array<() => void> = [];
  private openTimer?: NodeJS.Timeout;
  private closeTimer?: NodeJS.Timeout;

  readonly session: Session;
  readonly id: number;

  constructor(session: Session, id: number, state: State) {
    super({ allowHalfOpen: true, readableHighWaterMark: 64 * 1024 });
    this.session = session;
    this.id = id;
    this.state = state;
    if (state === 'init' && session.config.streamOpenTimeoutMs > 0) {
      this.openTimer = setTimeout(() => session.openTimedOut(), session.config.streamOpenTimeoutMs);
    }
  }

  private clearOpenTimer(): void {
    clearTimeout(this.openTimer);
    this.openTimer = undefined;
  }

  // Flags for the next frame: SYN on the first of an opened stream, ACK on
  // the first of an accepted one (hashicorp sendFlags).
  private sendFlags(): number {
    if (this.state === 'init') {
      this.state = 'synSent';
      return SYN;
    }
    if (this.state === 'synReceived') {
      this.state = 'established';
      return ACK;
    }
    return 0;
  }

  /** Bytes received and not yet taken by the reader. */
  private unconsumed(): number {
    return this.queued + this.readableLength;
  }

  /** Lets the peer send up to bytes unread on this stream (a stream of
   * bulk data on a link of large bandwidth-delay product): never below the
   * session's window. The peer learns it with the next window update,
   * which follows at once on an established stream. */
  growWindow(bytes: number): void {
    this.maxWindow = Math.max(this.maxWindow, bytes);
    if (this.state === 'established' || this.state === 'synReceived') this.sendWindowUpdate();
  }

  sendWindowUpdate(): void {
    const max = Math.max(this.session.config.maxStreamWindow, this.maxWindow);
    const delta = max - this.unconsumed() - this.recvWindow;
    const flags = this.sendFlags();
    if (delta < max / 2 && flags === 0) return;
    this.recvWindow += delta;
    this.session.sendControl(header(T_WINDOW, flags, this.id, delta));
  }

  private flush(): void {
    while (this.reading && this.queue.length) {
      const b = this.queue.shift()!;
      this.queued -= b.length;
      this.reading = this.push(b);
    }
    if (!this.queue.length && this.reading && (this.state === 'remoteClose' || this.state === 'closed')) {
      this.reading = false;
      this.push(null);
    }
  }

  override _read(): void {
    this.reading = true;
    this.flush();
    if (!this.open()) return;
    this.sendWindowUpdate();
    // Node calls _read before it takes what the reader asked for from its
    // buffer, and not again until something is pushed: when a read() takes
    // the whole buffer (the window's worth), the bytes still count as
    // unconsumed here and no update would go out. Look again once the read
    // took them.
    queueMicrotask(() => this.open() && this.sendWindowUpdate());
  }

  /** The stream may still receive. */
  private open(): boolean {
    return this.state !== 'reset' && this.state !== 'closed' && this.state !== 'remoteClose';
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.writeAll(chunk).then(() => cb(), cb);
  }

  private async writeAll(b: Buffer): Promise<void> {
    let off = 0;
    while (off < b.length) {
      switch (this.state) {
        case 'localClose':
        case 'closed':
          throw this.session.closed ? errSessionShutdown() : errStreamClosed();
        case 'reset':
          throw errReset();
      }
      if (this.session.closed) throw errSessionShutdown();
      if (this.sendWindow === 0) {
        await new Promise<void>((r) => this.sendWaiters.push(r));
        continue;
      }
      const n = Math.min(this.sendWindow, this.session.frame(), b.length - off);
      const flags = this.sendFlags();
      this.sendWindow -= n;
      await this.session.sendData(this, header(T_DATA, flags, this.id, n), b.subarray(off, off + n));
      off += n;
    }
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.closeWrite();
    cb();
  }

  /** hashicorp Close: FIN; the stream is done once both sides sent one. */
  closeWrite(): void {
    let done = false;
    switch (this.state) {
      case 'init':
      case 'synSent':
      case 'synReceived':
      case 'established':
        this.state = 'localClose';
        break;
      case 'remoteClose':
        this.state = 'closed';
        done = true;
        break;
      default:
        return;
    }
    this.clearOpenTimer();
    if (!done && this.session.config.streamCloseTimeoutMs > 0)
      this.closeTimer = setTimeout(() => this.forceClose(), this.session.config.streamCloseTimeoutMs);
    // sendClose runs after the state changed, so it carries FIN alone (the
    // SYN/ACK went out with open/accept's window update).
    this.session.sendControl(header(T_WINDOW, FIN, this.id, 0));
    this.wake();
    if (done) this.session.forget(this.id);
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.clearOpenTimer();
    clearTimeout(this.closeTimer);
    if (this.state !== 'closed' && this.state !== 'reset' && this.state !== 'localClose' && !this.session.closed) {
      // Abandoned while open: reset it so the other end stops.
      this.session.sendControl(header(T_WINDOW, RST, this.id, 0));
      this.state = 'reset';
    }
    this.session.forget(this.id);
    this.wake();
    cb(err);
  }

  private wake(): void {
    const w = this.sendWaiters;
    this.sendWaiters = [];
    for (const f of w) f();
  }

  // Frames from the other end.

  processFlags(flags: number): void {
    if (flags & ACK) {
      if (this.state === 'synSent') this.state = 'established';
      this.clearOpenTimer();
      this.session.establish(this.id);
    }
    if (flags & FIN) {
      switch (this.state) {
        case 'synSent':
        case 'synReceived':
        case 'established':
          this.state = 'remoteClose';
          break;
        case 'localClose':
          this.state = 'closed';
          this.clearOpenTimer();
          clearTimeout(this.closeTimer);
          this.session.forget(this.id);
          break;
        default:
          throw new YamuxError(`unexpected FIN in state ${this.state}`, 'EPROTO');
      }
      this.flush();
      this.wake();
    }
    if (flags & RST) {
      this.state = 'reset';
      this.clearOpenTimer();
      clearTimeout(this.closeTimer);
      const unaccepted = this.session.discardUnaccepted(this);
      this.session.forget(this.id);
      this.wake();
      if (unaccepted) {
        this.destroy();
      } else if (this.listenerCount('error') > 0) {
        this.destroy(errReset());
      } else {
        // A stream handed to an awaiting accept()/open() resolves on a Promise
        // microtask, whereas destroy(err) emits on process.nextTick (which runs
        // before Promise microtasks). Defer one microtask so the caller can
        // attach an 'error' listener, and never emit an unhandled 'error'.
        queueMicrotask(() => {
          if (this.destroyed) return;
          this.destroy(this.listenerCount('error') > 0 ? errReset() : undefined);
        });
      }
    }
  }

  incrSendWindow(flags: number, delta: number): void {
    this.processFlags(flags);
    this.sendWindow += delta;
    this.wake();
  }

  readData(flags: number, data: Buffer): void {
    this.processFlags(flags);
    if (data.length === 0) return;
    if (data.length > this.recvWindow) throw new YamuxError(`receive window exceeded (stream ${this.id})`, 'EPROTO');
    this.recvWindow -= data.length;
    this.queue.push(data);
    this.queued += data.length;
    this.flush();
  }

  /** The session went away: reads end after what was received. */
  forceClose(): void {
    if (this.state === 'reset') return;
    this.state = 'closed';
    this.clearOpenTimer();
    clearTimeout(this.closeTimer);
    this.session.forget(this.id);
    this.wake();
    this.reading = true;
    this.flush();
  }
}

interface Frame {
  stream: Stream;
  h: Buffer;
  body: Buffer;
  done(): void;
  fail(e: Error): void;
}

export class Session implements StreamMux {
  readonly kind = 'yamux' as const;
  readonly config: Config;
  closed = false;
  private streams = new Map<number, Stream>();
  private inflight = new Set<number>();
  private synWaiters: Array<() => void> = [];
  private nextId: number;
  private acceptQueue: Stream[] = [];
  private acceptWaiters: Array<{ res: (s: Stream) => void; rej: (e: Error) => void }> = [];
  private remoteGoAway = false;
  private readonly recvHeader = Buffer.alloc(HEADER);
  private headerBytes = 0;
  private recvBody?: Buffer;
  private bodyBytes = 0;
  private writeTimer?: NodeJS.Timeout;
  /** Data frames waiting for the budget, one per stream, in turn. */
  private waiting: Frame[] = [];
  /** Data bytes written to the connection, and those of them the peer
   * confirmed having received. */
  private sent = 0;
  private confirmed = 0;
  private budget = INITIAL_BUDGET;
  private written: Array<{ stream: Stream; end: number; n: number }> = [];
  private probes = 0;
  private probedAt = 0;
  /** A frame waited for the budget since the last confirmation. */
  private limited = false;
  /** The budget doubles each round trip until data first queues. */
  private slowStart = true;
  private baseRtts: Array<{ since: number; min: number }> = [];
  private pings = new Map<number, { ok: () => void; fail: (err: Error) => void }>();
  private pingId = 0;
  private keepAliveTimer?: NodeJS.Timeout;
  private readonly now: () => number;
  private lastFrameRecvAt: number;
  private closeErr?: Error;
  private closeListeners: Array<(err?: Error) => void> = [];

  readonly conn: Duplex;
  readonly client: boolean;

  constructor(conn: Duplex, client: boolean, config: Partial<Config> = {}) {
    this.conn = conn;
    this.client = client;
    this.config = { ...defaultConfig, ...config };
    this.now = config.now ?? (() => performance.now());
    this.lastFrameRecvAt = this.now();
    if (this.config.maxStreamWindow < INITIAL_WINDOW) throw new Error('maxStreamWindow below 256 KiB');
    this.nextId = client ? 1 : 2;
    conn.on('data', (chunk: Buffer) => this.onData(chunk));
    conn.on('drain', () => this.clearWriteTimer());
    conn.on('end', () => this.shutdown());
    conn.on('close', () => this.shutdown());
    conn.on('error', (e) => this.shutdown(e));
    if (this.config.keepAliveMs > 0) this.scheduleKeepAlive();
  }

  onClose(f: (err?: Error) => void): void {
    if (this.closed) f(this.closeErr);
    else this.closeListeners.push(f);
  }

  get numStreams(): number {
    return this.streams.size;
  }

  // Sending. Control frames go to the connection at once. A data frame
  // goes once the data on its way to the peer, unconfirmed, is below the
  // budget, or at once from a stream with less than a frame on its way (a
  // terminal's keys, a request); a stream writes its next frame once the
  // connection took the last, so the frames waiting take turns. Probes,
  // pings behind the data, confirm what arrived and time the round trip:
  // the budget grows while the data adds less than TARGET_QUEUE_MS to the
  // least round trip seen and shrinks when it adds more (LEDBAT), so the
  // link stays full and what waits ahead of a key stays short, whatever
  // the pipe, ssh and the network would take. A connection that takes
  // nothing for the write timeout closes the session.

  private write(b: Buffer, cb?: (e?: Error | null) => void): void {
    // Streams that keep writing may never let the connection drain: each
    // write it takes counts as progress.
    const taken = (e?: Error | null) => {
      this.writeTimer?.refresh();
      cb?.(e);
    };
    if (this.conn.write(b, taken) || this.writeTimer || this.closed) return;
    this.writeTimer = setTimeout(() => this.shutdown(new YamuxError('connection write timeout', 'ETIMEDOUT')), this.config.writeTimeoutMs);
  }

  private clearWriteTimer(): void {
    clearTimeout(this.writeTimer);
    this.writeTimer = undefined;
  }

  sendControl(h: Buffer): void {
    if (!this.closed) this.write(h);
  }

  /** The size of the next data frame. */
  frame(): number {
    return Math.max(MIN_FRAME, Math.min(FRAME, Math.floor(this.budget / 8)));
  }

  /** Settles once the connection took the frame: the caller's buffer is
   * kept until then. */
  sendData(stream: Stream, h: Buffer, body: Buffer): Promise<void> {
    if (this.closed) return Promise.reject(errSessionShutdown());
    return new Promise((done, fail) => {
      this.waiting.push({ stream, h, body, done, fail });
      this.pump();
    });
  }

  private pump(): void {
    for (let i = 0; i < this.waiting.length && !this.closed;) {
      const f = this.waiting[i]!;
      if (this.sent - this.confirmed >= this.budget && f.stream.unconfirmed >= this.frame()) {
        this.limited = true;
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      if (f.stream.state === 'reset') {
        f.fail(errReset());
        continue;
      }
      const n = HEADER + f.body.length;
      this.sent += n;
      f.stream.unconfirmed += n;
      this.written.push({ stream: f.stream, end: this.sent, n });
      this.conn.cork();
      try {
        this.write(f.h);
        this.write(f.body, (e) => (e ? f.fail(e) : f.done()));
      } finally {
        this.conn.uncork();
      }
    }
    this.probe();
  }

  /** A ping behind the data written, a fraction of the budget after the
   * last: the connection keeps order, so its answer confirms all before it. */
  private probe(): void {
    if (this.closed || this.sent === this.confirmed || this.probes >= PROBES) return;
    if (this.probes > 0 && this.sent - this.probedAt < this.budget / PROBES) return;
    const at = (this.probedAt = this.sent);
    const start = this.now();
    const id = this.pingId++ >>> 0;
    this.probes++;
    this.pings.set(id, {
      ok: () => {
        this.probes--;
        this.arrived(at, this.now() - start);
      },
      fail: () => {},
    });
    this.sendControl(header(T_PING, SYN, 0, id));
  }

  private arrived(at: number, rtt: number): void {
    const acked = at - this.confirmed;
    this.confirmed = at;
    while (this.written.length && this.written[0]!.end <= at) {
      const w = this.written.shift()!;
      w.stream.unconfirmed -= w.n;
    }
    const off = Math.max(-1, Math.min(1, (TARGET_QUEUE_MS - (rtt - this.baseRtt(rtt))) / TARGET_QUEUE_MS));
    // Grown only when it held data back: an idle session keeps its budget.
    let change = 0;
    if (off < 0) {
      this.slowStart = false;
      change = (off * acked) / 2;
    } else if (this.limited) change = this.slowStart ? off * acked : (off * acked * BUDGET_STEP) / this.budget;
    this.budget = Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, this.budget + change));
    this.limited = false;
    this.pump();
  }

  /** The least round trip of the base history, with rtt. */
  private baseRtt(rtt: number): number {
    const now = this.now();
    const last = this.baseRtts.at(-1);
    if (last && now - last.since < BASE_BUCKET_MS) last.min = Math.min(last.min, rtt);
    else this.baseRtts.push({ since: now, min: rtt });
    // By age, not by count: an idle session adds no buckets.
    while (now - this.baseRtts[0]!.since >= BASE_BUCKETS * BASE_BUCKET_MS) this.baseRtts.shift();
    return Math.min(...this.baseRtts.map((b) => b.min));
  }

  // Streams.

  async open(): Promise<Stream> {
    if (this.closed) throw errSessionShutdown();
    if (this.remoteGoAway) throw errRemoteGoAway();
    while (this.inflight.size >= this.config.acceptBacklog) {
      await new Promise<void>((r) => this.synWaiters.push(r));
      if (this.closed) throw errSessionShutdown();
    }
    const id = this.nextId;
    if (id >= 0xffffffff - 1) throw new YamuxError('streams exhausted', 'EEXHAUSTED');
    this.nextId += 2;
    const s = new Stream(this, id, 'init');
    this.streams.set(id, s);
    this.inflight.add(id);
    s.sendWindowUpdate();
    return s;
  }

  openTimedOut(): void {
    this.shutdown(new YamuxError('stream open timeout', 'ETIMEDOUT'));
  }

  accept(): Promise<Stream> {
    const s = this.acceptQueue.shift();
    if (s) {
      s.sendWindowUpdate();
      return Promise.resolve(s);
    }
    if (this.closed) return Promise.reject(this.closeErr ?? errSessionShutdown());
    return new Promise((res, rej) =>
      this.acceptWaiters.push({
        res: (s) => {
          s.sendWindowUpdate();
          res(s);
        },
        rej,
      }),
    );
  }

  establish(id: number): void {
    if (this.inflight.delete(id)) this.synWaiters.shift()?.();
  }

  forget(id: number): void {
    this.streams.delete(id);
    this.establish(id);
  }

  discardUnaccepted(stream: Stream): boolean {
    const index = this.acceptQueue.indexOf(stream);
    if (index < 0) return false;
    this.acceptQueue.splice(index, 1);
    return true;
  }

  async ping(timeoutMs = this.config.writeTimeoutMs): Promise<number> {
    if (this.closed) throw errSessionShutdown();
    const id = this.pingId++ >>> 0;
    const start = this.now();
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pings.delete(id);
        rej(new YamuxError('ping timeout', 'ETIMEDOUT'));
      }, timeoutMs);
      t.unref?.();
      this.pings.set(id, {
        ok: () => {
          clearTimeout(t);
          res(Math.max(0, this.now() - start));
        },
        fail: (err) => {
          clearTimeout(t);
          rej(err);
        },
      });
      this.sendControl(header(T_PING, SYN, 0, id));
    });
  }

  private scheduleKeepAlive(delayMs = this.config.keepAliveMs): void {
    clearTimeout(this.keepAliveTimer);
    this.keepAliveTimer = setTimeout(() => {
      if (this.closed) return;
      const idleMs = this.now() - this.lastFrameRecvAt;
      if (idleMs < this.config.keepAliveMs) {
        this.scheduleKeepAlive(Math.max(1, this.config.keepAliveMs - idleMs));
        return;
      }
      const probeSentAt = this.now();
      this.ping().then(
        () => !this.closed && this.scheduleKeepAlive(),
        () => {
          if (this.closed) return;
          const recentIdleMs = this.now() - this.lastFrameRecvAt;
          if (this.lastFrameRecvAt > probeSentAt || recentIdleMs < this.config.writeTimeoutMs) {
            this.scheduleKeepAlive(Math.max(1, this.config.keepAliveMs - Math.min(this.config.keepAliveMs, Math.max(0, recentIdleMs))));
            return;
          }
          this.shutdown(new YamuxError('keepalive timeout', 'ETIMEDOUT'));
        },
      );
    }, delayMs);
    this.keepAliveTimer.unref?.();
  }

  close(): void {
    this.shutdown();
  }

  private shutdown(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeErr = err;
    this.recvBody = undefined;
    clearTimeout(this.keepAliveTimer);
    this.clearWriteTimer();
    this.conn.destroy();
    for (const f of this.waiting) f.fail(errSessionShutdown());
    this.waiting = [];
    for (const s of [...this.streams.values()]) s.forceClose();
    for (const s of this.acceptQueue) s.forceClose();
    this.acceptQueue = [];
    for (const w of this.acceptWaiters) w.rej(err ?? errSessionShutdown());
    this.acceptWaiters = [];
    for (const p of this.pings.values()) p.fail(err ?? errSessionShutdown());
    this.pings.clear();
    for (const f of this.synWaiters) f();
    for (const f of this.closeListeners) f(err);
    this.closeListeners = [];
  }

  // Receiving.

  private onData(chunk: Buffer): void {
    try {
      let off = 0;
      const h = this.recvHeader;
      while (off < chunk.length && !this.closed) {
        if (this.headerBytes < HEADER) {
          const n = chunk.copy(h, this.headerBytes, off, Math.min(chunk.length, off + HEADER - this.headerBytes));
          off += n;
          this.headerBytes += n;
          if (this.headerBytes < HEADER) return;
          const version = h.readUInt8(0);
          if (version !== VERSION) throw new YamuxError(`invalid protocol version ${version}`, 'EPROTO');
          if (h.readUInt8(1) === T_DATA) {
            const length = h.readUInt32BE(8);
            if (length > this.config.maxStreamWindow) throw new YamuxError('data frame exceeds the maximum stream window', 'EPROTO');
            this.recvBody = Buffer.allocUnsafe(length);
            this.bodyBytes = 0;
          }
        }
        const body = this.recvBody;
        if (body) {
          const n = chunk.copy(body, this.bodyBytes, off, Math.min(chunk.length, off + body.length - this.bodyBytes));
          off += n;
          this.bodyBytes += n;
          if (this.bodyBytes < body.length) return;
        }
        const type = h.readUInt8(1);
        const flags = h.readUInt16BE(2);
        const id = h.readUInt32BE(4);
        const length = h.readUInt32BE(8);
        this.headerBytes = 0;
        this.recvBody = undefined;
        switch (type) {
          case T_DATA:
          case T_WINDOW:
            this.lastFrameRecvAt = this.now();
            this.handleStream(type, flags, id, length, body);
            break;
          case T_PING:
            this.lastFrameRecvAt = this.now();
            if (flags & SYN) this.sendControl(header(T_PING, ACK, 0, length));
            else {
              const p = this.pings.get(length);
              this.pings.delete(length);
              p?.ok();
            }
            break;
          case T_GOAWAY:
            if (length === GOAWAY_NORMAL) this.remoteGoAway = true;
            else throw new YamuxError(length === GOAWAY_PROTO ? 'yamux protocol error' : 'remote yamux error', 'EPROTO');
            break;
          default:
            throw new YamuxError(`invalid message type ${type}`, 'EPROTO');
        }
      }
    } catch (e) {
      if ((e as YamuxError).code === 'EPROTO') this.sendControl(header(T_GOAWAY, 0, 0, GOAWAY_PROTO));
      this.shutdown(e as Error);
    }
  }

  private handleStream(type: number, flags: number, id: number, length: number, body?: Buffer): void {
    if (flags & SYN) this.incoming(id);
    const s = this.streams.get(id);
    if (!s) return; // likely one we reset; its data is dropped
    if (type === T_WINDOW) s.incrSendWindow(flags, length);
    else s.readData(flags, body!);
  }

  private incoming(id: number): void {
    if (this.streams.has(id)) throw new YamuxError('duplicate stream declared', 'EPROTO');
    const s = new Stream(this, id, 'synReceived');
    this.streams.set(id, s);
    const w = this.acceptWaiters.shift();
    if (w) {
      w.res(s);
      return;
    }
    if (this.acceptQueue.length >= this.config.acceptBacklog) {
      this.streams.delete(id);
      this.sendControl(header(T_WINDOW, RST, id, 0));
      return;
    }
    this.acceptQueue.push(s);
  }
}

/** Closes a stream as hashicorp/yamux's Close does: a FIN, and what still
 * arrives is read and dropped until the other end closes too (a reset,
 * destroy(), would fail the other end while it still writes). */
export function closeStream(st: Duplex): void {
  // A reset destroys the stream and emits its error on the next tick: a
  // stream closed meanwhile must not fail the process.
  st.on('error', () => {});
  if (st.destroyed) return;
  st.end();
  // After the last 'readable' listener detaches, the runtime can reset
  // a bare resume() to paused on the next tick. Keep a consumer until FIN
  // so an upload rejected early can still return its receive credit.
  st.on('data', () => {});
  st.resume();
}

/** A duplex over a readable and a writable, e.g. a child's stdout/stdin. */
export function pairDuplex(readable: NodeJS.ReadableStream, writable: NodeJS.WritableStream): Duplex {
  const d = new Duplex({
    read() {
      readable.resume();
    },
    write(chunk, _enc, cb) {
      writable.write(chunk, cb);
    },
    final(cb) {
      writable.end();
      cb();
    },
    destroy(err, cb) {
      (writable as any).destroy?.();
      (readable as any).destroy?.();
      cb(err);
    },
  });
  readable.on('data', (c) => {
    if (!d.push(c)) readable.pause();
  });
  readable.on('end', () => d.push(null));
  readable.on('error', (e) => d.destroy(e));
  writable.on('error', (e) => d.destroy(e as Error));
  return d;
}

const YAMUX_CODED_ERR_RE = /^\[([A-Za-z0-9_]+)\]\s*(.*)$/s;

function toYamuxError(err: unknown, fallbackCode = 'ESESSIONSHUTDOWN'): YamuxError {
  if (err instanceof YamuxError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const match = YAMUX_CODED_ERR_RE.exec(raw);
  if (match) return new YamuxError(match[2] || raw, match[1]!);
  return new YamuxError(raw, fallbackCode);
}

type NativeStreamState = 'open' | 'sent-fin' | 'received-fin' | 'finished' | 'reset' | 'spliced';

/** Node Duplex adapter over an in-process Rust `NativeYamuxStream` (`net-yamux`). */
export class NativeYamuxStreamAdapter extends Duplex implements MuxStream {
  readonly id: number;
  private readonly mux: NativeYamuxMux;
  private readonly native: NativeYamuxStream;
  private state: NativeStreamState = 'open';
  private reading = false;
  private pulling = false;
  private inFlightRead?: Promise<void>;
  private readonly splicePrefix: Buffer[] = [];

  constructor(mux: NativeYamuxMux, native: NativeYamuxStream) {
    super({ allowHalfOpen: true, readableHighWaterMark: 64 * 1024 });
    this.mux = mux;
    this.native = native;
    this.id = native.id;
  }

  private get canReceive(): boolean {
    return !this.destroyed && (this.state === 'open' || this.state === 'sent-fin');
  }

  private get canSend(): boolean {
    return !this.destroyed && (this.state === 'open' || this.state === 'received-fin');
  }

  growWindow(bytes: number): void {
    if (this.destroyed || this.state === 'reset' || this.state === 'spliced') return;
    if (bytes > 0) this.native.growWindow(Math.min(0xffffffff, Math.trunc(bytes)));
  }

  override _read(): void {
    this.reading = true;
    if (!this.pulling && this.canReceive) {
      this.inFlightRead = this.pullLoop();
    }
  }

  private async pullLoop(): Promise<void> {
    this.pulling = true;
    try {
      while (this.reading && this.canReceive) {
        let chunk: Buffer | null;
        try {
          chunk = await this.native.read(64 * 1024);
        } catch (err) {
          if (this.state === 'spliced') return;
          this.handleRemoteReset(toYamuxError(err, 'ECONNRESET'));
          return;
        }
        if (this.state === 'spliced') {
          if (chunk && chunk.length > 0) this.splicePrefix.push(chunk);
          return;
        }
        if (chunk === null) {
          if (this.canReceive) {
            this.state = this.state === 'sent-fin' ? 'finished' : 'received-fin';
            if (this.state === 'finished') this.mux.forgetStream(this);
            this.reading = false;
            this.push(null);
          }
          return;
        }
        if (chunk.length > 0) {
          this.reading = this.push(chunk);
        }
      }
    } finally {
      this.pulling = false;
    }
  }

  private handleRemoteReset(err: YamuxError): void {
    if (this.state === 'reset' || this.state === 'spliced' || this.destroyed) return;
    this.state = 'reset';
    this.mux.forgetStream(this);
    const outErr = err.code === 'ECONNRESET' ? errReset() : err;
    if (this.listenerCount('error')) this.destroy(outErr);
    else {
      queueMicrotask(() => {
        if (!this.destroyed) this.destroy(this.listenerCount('error') ? outErr : undefined);
      });
    }
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (this.state === 'spliced') return cb(errStreamClosed());
    if (this.state === 'reset') return cb(errReset());
    if (this.mux.closed) return cb(errSessionShutdown());
    if (!this.canSend) return cb(errStreamClosed());
    void this.native.write(chunk).then(
      () => cb(),
      (err) => {
        const mapped = toYamuxError(err, 'ESTREAMCLOSED');
        if (mapped.code === 'ECONNRESET') this.state = 'reset';
        cb(mapped);
      },
    );
  }

  override _final(cb: (err?: Error | null) => void): void {
    if (this.canSend && !this.mux.closed) {
      this.state = this.state === 'received-fin' ? 'finished' : 'sent-fin';
      this.native.finish();
      if (this.state === 'finished') this.mux.forgetStream(this);
    }
    cb();
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (this.state === 'spliced') {
      this.mux.forgetStream(this);
      cb(err);
      return;
    }
    const shouldReset = !this.mux.closed && this.state !== 'reset' && this.state !== 'finished';
    if (shouldReset) this.state = 'reset';
    if (shouldReset || this.mux.closed) this.mux.forgetStream(this);
    if (shouldReset) this.native.reset();
    cb(err);
  }

  async takeNativeSpliceHandle(): Promise<NativeSpliceHandoff | null> {
    if (this.destroyed || this.mux.closed || (this.state !== 'open' && this.state !== 'received-fin')) return null;
    const handle = this.native.spliceHandle;
    if (!handle) return null;
    this.state = 'spliced';
    this.reading = false;
    this.native.prepareSplice();
    if (this.inFlightRead) {
      await this.inFlightRead;
    }
    const chunks: Buffer[] = [];
    for (;;) {
      const buffered = this.read() as Buffer | null;
      if (!buffered) break;
      chunks.push(Buffer.isBuffer(buffered) ? buffered : Buffer.from(buffered));
    }
    for (const c of this.splicePrefix) chunks.push(c);
    this.splicePrefix.length = 0;
    this.mux.forgetStream(this);
    return {
      handle,
      ...(chunks.length > 0 ? { initialReadBytes: Buffer.concat(chunks) } : {}),
      abort: () => {
        this.native.reset();
      },
    };
  }
}

/** How long an orderly close may keep the connection to send accepted writes. */
const CLOSE_DRAIN_MS = 1_000;

/** In-process Rust Yamux StreamMux (`net-yamux` with 50 ms LEDBAT congestion
 * control) backed by `native.node` over any Node Duplex connection. */
export class NativeYamuxMux implements StreamMux {
  readonly kind = 'yamux' as const;
  private readonly conn?: Duplex;
  private readonly native: NativeYamuxSession;
  private readonly config: Config;
  private readonly streams = new Map<number, NativeYamuxStreamAdapter>();
  private readonly closeListeners: Array<(err?: Error) => void> = [];
  private readonly outbound: Promise<void>;
  /** `draining` is closed to every caller; only accepted writes still leave. */
  private phase: 'open' | 'draining' | 'closed' = 'open';
  private closeErr?: Error;

  constructor(conn: Duplex | NativeTransportProcess, client: boolean, cfg: Partial<Config> = {}, addon?: NativeAddon) {
    const resolved = addon ?? getLoadedNativeAddonSync();
    if (!resolved) throw new YamuxError('native addon unavailable', 'ENOTSUP');
    this.config = { ...defaultConfig, ...cfg };
    const nativeCfg: NativeYamuxConfig = {
      maxStreamWindow: this.config.maxStreamWindow,
      acceptBacklog: this.config.acceptBacklog,
      keepAliveMs: this.config.keepAliveMs,
      writeTimeoutMs: this.config.writeTimeoutMs,
      streamOpenTimeoutMs: this.config.streamOpenTimeoutMs,
      streamCloseTimeoutMs: this.config.streamCloseTimeoutMs,
    };
    if ('yamux' in conn) {
      this.native = conn.yamux(nativeCfg);
      this.outbound = Promise.resolve();
    } else {
      this.conn = conn;
      this.native = new resolved.NativeYamuxSession(client, nativeCfg);

      conn.on('data', (chunk: Buffer) => {
        if (this.closed) return;
        if (!this.native.pushWire(chunk)) {
          conn.pause();
          void this.native.waitWireWritable().then(() => {
            if (!this.closed && !conn.destroyed) conn.resume();
          });
        }
      });
      conn.once('end', () => {
        if (!this.closed) this.native.endWire();
      });
      conn.once('close', () => this.shutdown());
      conn.on('error', (err) => this.shutdown(err));

      this.outbound = this.pumpOutbound(conn);
    }
    // While draining, `drain` ends the connection.
    const nativeClosed = (err?: Error) => {
      if (this.phase === 'open') this.shutdown(err);
    };
    void this.native.waitClosed().then(
      (reason) => nativeClosed(reason ? toYamuxError(reason) : undefined),
      (err) => nativeClosed(toYamuxError(err)),
    );
  }

  get closed(): boolean {
    return this.phase !== 'open';
  }

  get numStreams(): number {
    return this.streams.size;
  }

  private async pumpOutbound(conn: Duplex): Promise<void> {
    for (;;) {
      let chunk: Buffer | null;
      try {
        chunk = await this.native.pullWire();
      } catch {
        break;
      }
      if (!chunk || this.phase === 'closed' || conn.destroyed || conn.writableEnded) break;
      try {
        if (!conn.write(chunk)) {
          await new Promise<void>((resolve) => {
            const done = () => {
              conn.off('drain', done).off('close', done).off('error', done);
              resolve();
            };
            conn.once('drain', done).once('close', done).once('error', done);
          });
        }
      } catch (err) {
        this.shutdown(err instanceof Error ? err : new Error(String(err)));
        break;
      }
    }
  }

  async open(): Promise<NativeYamuxStreamAdapter> {
    if (this.closed) throw this.closeErr ?? errSessionShutdown();
    try {
      const nativeStream = await this.native.openStream();
      if (this.closed) {
        nativeStream.reset();
        throw this.closeErr ?? errSessionShutdown();
      }
      const stream = new NativeYamuxStreamAdapter(this, nativeStream);
      this.streams.set(stream.id, stream);
      return stream;
    } catch (err) {
      throw toYamuxError(err, 'ESESSIONSHUTDOWN');
    }
  }

  async accept(): Promise<NativeYamuxStreamAdapter> {
    if (this.closed) throw this.closeErr ?? errSessionShutdown();
    try {
      const nativeStream = await this.native.acceptStream();
      if (this.closed) {
        nativeStream.reset();
        throw this.closeErr ?? errSessionShutdown();
      }
      const stream = new NativeYamuxStreamAdapter(this, nativeStream);
      this.streams.set(stream.id, stream);
      return stream;
    } catch (err) {
      throw toYamuxError(err, 'ESESSIONSHUTDOWN');
    }
  }

  async ping(timeoutMs = this.config.writeTimeoutMs): Promise<number> {
    if (this.closed) throw this.closeErr ?? errSessionShutdown();
    try {
      return await this.native.ping(timeoutMs);
    } catch (err) {
      throw toYamuxError(err, 'ETIMEDOUT');
    }
  }

  goAway(): void {
    if (!this.closed) this.native.goAway();
  }

  onClose(fn: (err?: Error) => void): void {
    if (this.closed) fn(this.closeErr);
    else this.closeListeners.push(fn);
  }

  /** Closes to callers at once; the connection ends when the writes that streams
   * had accepted are sent, or after `CLOSE_DRAIN_MS`. */
  close(): void {
    if (this.closed) return;
    this.end('draining');
    void this.drain();
  }

  private async drain(): Promise<void> {
    const deadline = setTimeout(() => this.shutdown(), CLOSE_DRAIN_MS);
    await this.outbound;
    const conn = this.conn;
    if (conn && !conn.destroyed) {
      await new Promise<void>((resolve) => {
        conn.once('close', resolve);
        conn.end(resolve);
      });
    }
    clearTimeout(deadline);
    this.shutdown();
  }

  /** @internal */
  forgetStream(stream: NativeYamuxStreamAdapter): void {
    if (this.streams.get(stream.id) === stream) {
      this.streams.delete(stream.id);
    }
  }

  private shutdown(err?: Error): void {
    if (this.phase === 'open') this.end('closed', err);
    this.phase = 'closed';
    this.conn?.destroy();
  }

  private end(phase: 'draining' | 'closed', err?: Error): void {
    this.phase = phase;
    this.closeErr = err;
    this.native.close();
    const closeErr = err ?? errSessionShutdown();
    for (const s of [...this.streams.values()]) {
      this.streams.delete(s.id);
      if (!s.destroyed) s.destroy(s.listenerCount('error') ? closeErr : undefined);
    }
    const listeners = this.closeListeners.splice(0);
    for (const fn of listeners) fn(err);
  }
}

/** Creates a Yamux `StreamMux` over `conn`. Uses in-process Rust `net-yamux`
 * (with full 50 ms LEDBAT congestion control) whenever the core native addon is
 * available and no custom virtual clock (`cfg.now`) is passed; falls back to
 * the pure-TS `Session` otherwise. */
export function createYamux(conn: Duplex, client: boolean, cfg: Partial<Config> = {}): StreamMux {
  if (!cfg.now) {
    const addon = getLoadedNativeAddonSync();
    if (addon) return new NativeYamuxMux(conn, client, cfg, addon);
  }
  return new Session(conn, client, cfg);
}
