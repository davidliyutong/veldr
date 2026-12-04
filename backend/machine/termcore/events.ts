// Monotonic `seq` event bus, credit-windowed stream channel, and `hc` wire
// connection framing for `InternalTerminalCore`: handles handshake/hello,
// framed dispatch, SubscribeParams filtering, bounded queues with `missed`
// snapshot fallback on overflow, and `WINDOW` credit accounting.
import type { Socket } from 'node:net';
import { Reader } from '#shared/lib/streamio.ts';
import type { Exit, Hello, SubscribeParams, Terminal } from '#shared/proto/hc/types.ts';
import { GENERATION, Kind, MAX_HELLO, WINDOW, encodeFrame, readFrame } from '#shared/proto/hc/wire.ts';

export type EventType =
  | 'created'
  | 'exited'
  | 'finished'
  | 'removed'
  | 'title'
  | 'status'
  | 'foreground'
  | 'doc'
  | 'updated'
  | 'labels'
  | 'keep'
  | 'size'
  | 'turn';

export interface BusEvent {
  type: EventType;
  terminal: string;
  data: unknown;
  record?: Terminal | null;
  docName?: string;
}

export interface SubscriberSink {
  writeData(chunk: Buffer): void;
  isOpen(): boolean;
}

export interface EventBusOptions {
  maxQueueItems?: number;
  maxQueueBytes?: number;
  heartbeatMs?: number;
  snapshot: () => Terminal[];
}

export interface HcClientSession {
  socket: Socket;
  nextChannel: number;
  streams: Map<number, CreditStream>;
  subs: Map<number, EventSubscription>;
  writeRaw(buf: Buffer): void;
  reply(id: number, result: unknown): void;
  fail(id: number, kind: string, message: string, code?: number): void;
}

const DEFAULT_MAX_QUEUE_ITEMS = 256;
const DEFAULT_MAX_QUEUE_BYTES = 512 * 1024;
const DEFAULT_HEARTBEAT_MS = 15_000;
const MAX_DATA_CHUNK = 64 * 1024;
const STREAM_QUEUE_CAP = 4 * 1024 * 1024;
const STREAM_EXIT_DRAIN_MS = 5000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const RAW_RING_CAP = 512 * 1024;

export const SUPPORTED_METHODS: readonly string[] = [
  'hello',
  'terminal.run',
  'terminal.list',
  'terminal.get',
  'terminal.read',
  'terminal.kill',
  'terminal.rm',
  'terminal.keep',
  'terminal.label',
  'terminal.interrupt',
  'terminal.attach',
  'events.subscribe',
  'doc.get',
  'doc.set',
  'templates.list',
  'machine.exec',
];
export const SUPPORTED_FEATURES: readonly string[] = ['paint_end', 'internal'];

export function parseRpcRequest(payload: Buffer): { id: number; method: string; params: Record<string, unknown> } | null {
  let req: { id?: number | null; method?: string; params?: unknown };
  try {
    req = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (req.id === undefined || req.id === null || typeof req.method !== 'string') return null;
  return { id: req.id, method: req.method, params: isRecordObj(req.params) ? req.params : {} };
}

export const isRecordObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isStringRecord = (v: unknown): v is Record<string, string> =>
  isRecordObj(v) && Object.values(v).every((x) => typeof x === 'string');

/** Bounded raw byte ring buffer for initial paint replay on `terminal.attach`. */
export class BoundedRing {
  private readonly cap: number;
  private readonly chunks: Buffer[] = [];
  private total = 0;

  constructor(cap = RAW_RING_CAP) {
    this.cap = cap;
  }

  push(data: Uint8Array): void {
    if (data.byteLength === 0) return;
    const copy = Buffer.from(data);
    this.chunks.push(copy);
    this.total += copy.length;
    while (this.total > this.cap && this.chunks.length > 0) {
      const excess = this.total - this.cap;
      const head = this.chunks[0]!;
      if (head.length <= excess) {
        this.chunks.shift();
        this.total -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.total -= excess;
      }
    }
  }

  snapshot(): Buffer {
    return this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks, this.total);
  }
}

export interface ParsedRunParams {
  argv: string[];
  name: string | null;
  labels: Record<string, string>;
  env?: Record<string, string>;
  cols: number;
  rows: number;
  cwd: string;
  parent: string | null;
  keep: boolean;
  autoRm: boolean;
}

/** Validates and normalizes `terminal.run` JSON-RPC parameters. */
export function parseRunParams(
  p: Record<string, unknown>,
  defaultHome: string,
  fallbackShell: () => string[],
): { ok: true; value: ParsedRunParams } | { ok: false; error: string } {
  let argv: string[];
  if (Array.isArray(p.argv) && p.argv.length > 0) {
    if (!p.argv.every((x): x is string => typeof x === 'string' && !x.includes('\0')) || p.argv[0] === '') {
      return { ok: false, error: 'invalid argv' };
    }
    argv = [...p.argv];
  } else if (typeof p.line === 'string') {
    if (p.line.includes('\0')) return { ok: false, error: 'invalid line' };
    argv = ['/bin/sh', '-c', p.line];
  } else {
    argv = fallbackShell();
  }
  const labels = p.labels === undefined || p.labels === null ? {} : isStringRecord(p.labels) ? { ...p.labels } : null;
  if (labels === null) return { ok: false, error: 'labels must be a string map' };
  const env = p.env === undefined || p.env === null ? undefined : isStringRecord(p.env) ? { ...p.env } : null;
  if (env === null) return { ok: false, error: 'env must be a string map' };
  const size = isRecordObj(p.size) ? p.size : {};
  const cols = Math.max(1, Math.min(65535, Math.trunc(Number(size.cols ?? p.cols ?? 80)) || 80));
  const rows = Math.max(1, Math.min(65535, Math.trunc(Number(size.rows ?? p.rows ?? 24)) || 24));
  return {
    ok: true,
    value: {
      argv,
      name: typeof p.name === 'string' && p.name !== '' ? p.name : null,
      labels,
      env,
      cols,
      rows,
      cwd: typeof p.cwd === 'string' && p.cwd !== '' ? p.cwd : defaultHome,
      parent: p.no_parent === true ? null : typeof p.parent === 'string' && p.parent !== '' ? p.parent : null,
      keep: p.keep === true,
      autoRm: p.rm === true,
    },
  };
}

/** Parses `events.subscribe` JSON-RPC filter parameters. */
export function parseSubscribeParams(p: Record<string, unknown>, resolveAddr: (t: string) => string): SubscribeParams {
  const filter: SubscribeParams = {};
  if (typeof p.terminal === 'string' && p.terminal !== '') filter.terminal = resolveAddr(p.terminal);
  if (typeof p.children_of === 'string' && p.children_of !== '') filter.children_of = p.children_of;
  if (isStringRecord(p.labels)) filter.labels = { ...p.labels };
  if (Array.isArray(p.docs) && p.docs.every((d): d is string => typeof d === 'string')) filter.docs = [...p.docs];
  return filter;
}

/** Credit-windowed `hc` terminal stream (`Kind.Data`, `Kind.Resize`, `Kind.Close`). */
export class CreditStream {
  readonly channel: number;
  readonly terminalAddr: string;
  readonly observe: boolean;
  readonly resizeNotifications: boolean;
  focused = false;

  private readonly writeFrame: (buf: Buffer) => void;
  private readonly onDetach: () => void;
  private credit = WINDOW;
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private pendingExit: Exit | null = null;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(opts: {
    channel: number;
    terminalAddr: string;
    observe: boolean;
    resizeNotifications: boolean;
    writeFrame: (buf: Buffer) => void;
    onDetach: () => void;
  }) {
    this.channel = opts.channel;
    this.terminalAddr = opts.terminalAddr;
    this.observe = opts.observe;
    this.resizeNotifications = opts.resizeNotifications;
    this.writeFrame = opts.writeFrame;
    this.onDetach = opts.onDetach;
  }

  sendData(data: Uint8Array): void {
    if (this.closed || data.byteLength === 0) return;
    const buf = Buffer.from(data);
    this.queue.push(buf);
    this.queuedBytes += buf.length;
    while (this.queuedBytes > STREAM_QUEUE_CAP && this.queue.length > 1) {
      this.queuedBytes -= this.queue.shift()!.length;
    }
    this.flush();
  }

  addCredit(n: number): void {
    if (this.closed || n <= 0) return;
    this.credit = Math.min(this.credit + n, 16 << 20);
    this.flush();
  }

  sendResize(cols: number, rows: number): void {
    if (this.closed) return;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt16LE(cols, 0);
    payload.writeUInt16LE(rows, 2);
    this.writeFrame(encodeFrame(this.channel, Kind.Resize, payload));
  }

  finishWithExit(exit: Exit): void {
    if (this.closed) return;
    this.pendingExit = exit;
    this.flush();
    if (!this.closed && this.exitTimer === undefined) {
      this.exitTimer = setTimeout(() => {
        if (!this.closed) this.sendCloseAndDetach(exit);
      }, STREAM_EXIT_DRAIN_MS);
      this.exitTimer.unref?.();
    }
  }

  private flush(): void {
    while (!this.closed && this.credit > 0 && this.queue.length > 0) {
      const head = this.queue[0]!;
      const n = Math.min(head.length, this.credit, MAX_DATA_CHUNK);
      const slice = n === head.length ? this.queue.shift()! : head.subarray(0, n);
      if (n < head.length) this.queue[0] = head.subarray(n);
      this.queuedBytes -= slice.length;
      this.credit -= slice.length;
      this.writeFrame(encodeFrame(this.channel, Kind.Data, slice));
    }
    if (!this.closed && this.pendingExit && this.queue.length === 0) {
      this.sendCloseAndDetach(this.pendingExit);
    }
  }

  private sendCloseAndDetach(exit: Exit): void {
    if (this.closed) return;
    this.closed = true;
    if (this.exitTimer !== undefined) clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    this.queue = [];
    this.queuedBytes = 0;
    this.writeFrame(encodeFrame(this.channel, Kind.Close, Buffer.from(JSON.stringify(exit), 'utf8')));
    this.onDetach();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.exitTimer !== undefined) clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    this.queue = [];
    this.queuedBytes = 0;
    this.onDetach();
  }
}

/** Serves one `hc` Generation 1 client connection (handshake + framed loop). */
export async function runHcWireSession(
  socket: Socket,
  opts: {
    hello: (framed: boolean) => Hello;
    onSession: (s: HcClientSession) => () => void;
    onRpc: (s: HcClientSession, payload: Buffer) => void;
    onChannel: (s: HcClientSession, channel: number, kind: number, payload: Buffer) => void;
  },
): Promise<void> {
  const writeRaw = (buf: Buffer) => {
    if (!socket.destroyed && socket.writable) socket.write(buf);
  };
  const session: HcClientSession = {
    socket,
    nextChannel: 1,
    streams: new Map(),
    subs: new Map(),
    writeRaw,
    reply: (id, result) => writeRaw(encodeFrame(0, Kind.Data, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }), 'utf8'))),
    fail: (id, kind, message, code = -32000) =>
      writeRaw(
        encodeFrame(0, Kind.Data, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data: { kind } } }), 'utf8')),
      ),
  };

  const cleanup = opts.onSession(session);
  try {
    const reader = new Reader(socket);
    const hsTimer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
    let line: string;
    try {
      line = await reader.line(MAX_HELLO);
    } finally {
      clearTimeout(hsTimer);
    }
    let req: { id?: number; params?: { framed?: boolean; generation?: number } };
    try {
      req = JSON.parse(line);
    } catch {
      socket.end(
        JSON.stringify({ jsonrpc: '2.0', id: 0, error: { code: -32700, message: 'invalid handshake json', data: { kind: 'usage' } } }) +
          '\n',
      );
      return;
    }
    const reqId = req.id ?? 0;
    const wantGen = req.params?.generation;
    if (wantGen !== undefined && wantGen !== GENERATION) {
      socket.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: reqId,
          error: { code: -32000, message: `unsupported generation ${wantGen}`, data: { kind: 'unsupported' } },
        }) + '\n',
      );
      return;
    }
    const framed = req.params?.framed === true;
    socket.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, result: opts.hello(framed) }) + '\n');
    if (!framed) return void socket.end();

    for (let frame = await readFrame(reader); frame !== null; frame = await readFrame(reader)) {
      if (frame.channel === 0) {
        if (frame.kind === Kind.Data) opts.onRpc(session, frame.payload);
      } else {
        opts.onChannel(session, frame.channel, frame.kind, frame.payload);
      }
    }
  } finally {
    for (const st of [...session.streams.values()]) st.close();
    for (const sub of [...session.subs.values()]) sub.close();
    session.streams.clear();
    session.subs.clear();
    cleanup();
    socket.destroy();
  }
}

/** Routes a client-sent non-zero channel frame to an event subscription or terminal stream. */
export function routeChannelFrame(
  cli: HcClientSession,
  channel: number,
  kind: number,
  payload: Buffer,
  hooks: {
    onInput: (terminalAddr: string, payload: Buffer) => void;
    onResize: (stream: CreditStream, cols: number, rows: number) => void;
  },
): void {
  const sub = cli.subs.get(channel);
  if (sub) {
    if (kind === Kind.Credit && payload.length === 4) sub.addCredit(payload.readUInt32LE(0));
    else if (kind === Kind.Close) sub.close();
    return;
  }
  const stream = cli.streams.get(channel);
  if (!stream) return;
  if ((kind === Kind.Data || kind === Kind.AutomaticInput) && !stream.observe) hooks.onInput(stream.terminalAddr, payload);
  else if (kind === Kind.Credit && payload.length === 4) stream.addCredit(payload.readUInt32LE(0));
  else if (kind === Kind.Resize && !stream.observe && payload.length === 4) {
    const cols = payload.readUInt16LE(0);
    const rows = payload.readUInt16LE(2);
    if (cols >= 1 && rows >= 1) hooks.onResize(stream, cols, rows);
  } else if (kind === Kind.Focus && !stream.observe && payload.length >= 1) stream.focused = payload[0] !== 0;
  else if (kind === Kind.Close) stream.close();
}

/** Whether `term` matches `filter`'s terminal predicates (`terminal`, `children_of`, `labels`). */
export function terminalMatchesFilter(term: Terminal, filter: SubscribeParams): boolean {
  if (filter.terminal && term.address !== filter.terminal && term.name !== filter.terminal) return false;
  if (filter.children_of && term.parent !== filter.children_of) return false;
  if (filter.labels) {
    const labels = term.labels ?? {};
    for (const [k, v] of Object.entries(filter.labels)) if (labels[k] !== v) return false;
  }
  return true;
}

/** Filters a terminal snapshot according to `SubscribeParams`. */
export function filterTerminals(terminals: readonly Terminal[], filter: SubscribeParams): Terminal[] {
  return terminals.filter((t) => terminalMatchesFilter(t, filter));
}

function eventMatchesFilter(ev: BusEvent, filter: SubscribeParams): boolean {
  const hasTermPred = Boolean(filter.terminal || filter.children_of || (filter.labels && Object.keys(filter.labels).length > 0));
  if (ev.type === 'doc') {
    if (filter.docs !== undefined) return !!ev.docName && filter.docs.includes(ev.docName);
    return !hasTermPred;
  }
  if (ev.record) return terminalMatchesFilter(ev.record, filter);
  if (filter.terminal) return ev.terminal === filter.terminal;
  return !filter.children_of && !(filter.labels && Object.keys(filter.labels).length > 0);
}

/** Handle for one active `events.subscribe` channel on the bus. */
export class EventSubscription {
  private readonly filter: SubscribeParams;
  private readonly sink: SubscriberSink;
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly snapshotFn: () => Terminal[];
  private readonly seqFn: () => number;
  private readonly onCloseCb: () => void;

  private credit = WINDOW;
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private inflight: Buffer | null = null;
  private missedPending = false;
  private closed = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(opts: {
    filter: SubscribeParams;
    sink: SubscriberSink;
    maxItems: number;
    maxBytes: number;
    heartbeatMs: number;
    snapshot: () => Terminal[];
    seq: () => number;
    onClose: () => void;
  }) {
    this.filter = opts.filter;
    this.sink = opts.sink;
    this.maxItems = opts.maxItems;
    this.maxBytes = opts.maxBytes;
    this.snapshotFn = opts.snapshot;
    this.seqFn = opts.seq;
    this.onCloseCb = opts.onClose;

    if (opts.heartbeatMs > 0) {
      this.heartbeat = setInterval(() => {
        if (this.closed || !this.sink.isOpen()) return this.close();
        if (this.queue.length === 0 && !this.inflight && !this.missedPending && this.credit > 0) {
          this.enqueueLine(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', params: { seq: this.seqFn() } }) + '\n');
        }
      }, opts.heartbeatMs);
      this.heartbeat.unref?.();
    }
  }

  addCredit(n: number): void {
    if (this.closed || n <= 0) return;
    this.credit = Math.min(this.credit + n, 16 << 20);
    this.flush();
  }

  deliver(seq: number, ev: BusEvent): void {
    if (this.closed || !this.sink.isOpen()) return this.close();
    if (!eventMatchesFilter(ev, this.filter) || this.missedPending) return;
    this.enqueueLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'event',
        params: { seq, type: ev.type, terminal: ev.terminal, machine: '', data: ev.data },
      }) + '\n',
    );
  }

  private enqueueLine(line: string): void {
    const buf = Buffer.from(line, 'utf8');
    if (this.queue.length >= this.maxItems || this.queuedBytes + buf.length > this.maxBytes) {
      this.queue = [];
      this.queuedBytes = 0;
      this.missedPending = true;
      this.flush();
      return;
    }
    this.queue.push(buf);
    this.queuedBytes += buf.length;
    this.flush();
  }

  private flush(): void {
    if (this.closed || !this.sink.isOpen()) return;
    while (this.credit > 0) {
      if (!this.inflight) {
        if (this.queue.length > 0) {
          const next = this.queue.shift()!;
          this.queuedBytes -= next.length;
          this.inflight = next;
        } else if (this.missedPending) {
          this.missedPending = false;
          const terminals = filterTerminals(this.snapshotFn(), this.filter);
          this.inflight = Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', method: 'missed', params: { seq: this.seqFn(), terminals } }) + '\n',
            'utf8',
          );
        } else break;
      }
      const sendLen = Math.min(this.inflight.length, this.credit, MAX_DATA_CHUNK);
      if (sendLen <= 0) break;
      const chunk = sendLen === this.inflight.length ? this.inflight : this.inflight.subarray(0, sendLen);
      this.inflight = sendLen === this.inflight.length ? null : this.inflight.subarray(sendLen);
      this.credit -= chunk.length;
      this.sink.writeData(chunk);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.queue = [];
    this.queuedBytes = 0;
    this.inflight = null;
    this.onCloseCb();
  }
}

/** Monotonic event bus shared across all `InternalTerminalCore` clients. */
export class EventBus {
  private _seq = 0;
  private readonly subs = new Set<EventSubscription>();
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly heartbeatMs: number;
  private readonly snapshot: () => Terminal[];

  constructor(opts: EventBusOptions) {
    this.maxItems = opts.maxQueueItems ?? DEFAULT_MAX_QUEUE_ITEMS;
    this.maxBytes = opts.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.snapshot = opts.snapshot;
  }

  get seq(): number {
    return this._seq;
  }
  get subscriberCount(): number {
    return this.subs.size;
  }

  subscribe(filter: SubscribeParams, sink: SubscriberSink): { sub: EventSubscription; seq: number; terminals: Terminal[] } {
    const seq = this._seq;
    const terminals = filterTerminals(this.snapshot(), filter);
    const sub = new EventSubscription({
      filter,
      sink,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
      heartbeatMs: this.heartbeatMs,
      snapshot: this.snapshot,
      seq: () => this._seq,
      onClose: () => {
        this.subs.delete(sub);
      },
    });
    this.subs.add(sub);
    return { sub, seq, terminals };
  }

  emit(ev: BusEvent): number {
    const seq = ++this._seq;
    for (const sub of [...this.subs]) sub.deliver(seq, ev);
    return seq;
  }

  closeAll(): void {
    for (const sub of [...this.subs]) sub.close();
  }
}
