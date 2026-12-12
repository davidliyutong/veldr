// QUIC StreamMux stdio helper client speaking the length-prefixed binary
// framing protocol of `native/quic`.
//
// Wire layout on stdin (TS host -> Go helper) and stdout (Go helper -> TS host):
//   [0..3]  length   : uint32be  (5 + len(body), max body 1 MiB)
//   [4]     type     : uint8     (0x01=CMD, 0x02=EVENT, 0x03=STREAM_DATA, 0x04=STREAM_FIN, 0x05=STREAM_RESET, 0x06=DATAGRAM, 0x07=STREAM_CREDIT)
//   [5..8]  streamId : uint32be  (0 for CMD/EVENT/DATAGRAM; u32 ID for streams)
//   [9..]   body     : bytes     (UTF-8 JSON for CMD/EVENT; raw bytes for STREAM_DATA/DATAGRAM; u32be grantBytes for STREAM_CREDIT)
//
// Node APIs only: runs under both Bun and Electron (Node).
import { spawn } from 'node:child_process';
import { Duplex, type Readable, type Writable } from 'node:stream';
import type { MuxStream, StreamMux } from './mux.ts';

export const QUIC_PROTOCOL_VERSION = 1;
export const QUIC_LENGTH_PREFIX_SIZE = 4;
export const QUIC_HEADER_SIZE = 5;
export const QUIC_FRAME_OVERHEAD = QUIC_LENGTH_PREFIX_SIZE + QUIC_HEADER_SIZE;
export const QUIC_MAX_FRAME_BODY = 1 << 20; // 1 MiB
export const QUIC_MAX_WRITE_CHUNK = 64 * 1024; // 64 KiB
export const QUIC_STREAM_CREDIT_INITIAL = 4 << 20; // 4 MiB per stream
export const QUIC_STREAM_CREDIT_MIN_CHARGE = 1 << 10; // 1 KiB minimum charge per STREAM_DATA frame
export const QUIC_STREAM_CREDIT_BATCH = 256 << 10; // 256 KiB batch grant threshold

const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_LISTEN_TIMEOUT_MS = 10_000;
const DEFAULT_DIAL_TIMEOUT_MS = 30_000;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const DEFAULT_ACCEPT_BACKLOG = 512;
const EXIT_DRAIN_GRACE_MS = 50;
const MAX_STDERR_LINE_BYTES = 16 * 1024;

const EMPTY_BODY = Buffer.alloc(0);

export const QuicFrameType = {
  Cmd: 0x01,
  Event: 0x02,
  StreamData: 0x03,
  StreamFin: 0x04,
  StreamReset: 0x05,
  Datagram: 0x06,
  StreamCredit: 0x07,
} as const;

export type QuicFrameTypeValue = (typeof QuicFrameType)[keyof typeof QuicFrameType];

export interface QuicStdioFrame {
  readonly type: QuicFrameTypeValue;
  readonly streamId: number;
  readonly body: Uint8Array;
}

export type QuicCommand =
  | { op: 'listen'; bind?: string; peerSpkiSha256: string; token: string; acceptTimeoutMs?: number }
  | { op: 'dial'; addr: string; peerSpkiSha256: string; token: string; timeoutMs?: number }
  | { op: 'openStream'; reqId: number }
  | { op: 'close' }
  | { op: 'shutdown' };

export type QuicEvent =
  | { event: 'ready'; version: number; spkiSha256: string }
  | { event: 'listening'; port: number; addr: string; spkiSha256: string }
  | { event: 'connected'; remoteAddr: string; datagrams: boolean }
  | { event: 'streamOpened'; reqId?: number; streamId: number; initiator: 'local' | 'remote' }
  | { event: 'error'; reqId?: number; code: string; message: string }
  | { event: 'closed'; reason: string };

export class QuicFramingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'QuicFramingError';
    this.code = code;
  }
}

export class QuicMuxError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'QuicMuxError';
    this.code = code;
  }
}

export const errQuicClosed = (reason?: string): QuicMuxError =>
  new QuicMuxError('ESESSIONSHUTDOWN', reason ? `quic session closed: ${reason}` : 'quic session closed');

const errQuicReset = (): QuicMuxError => new QuicMuxError('ECONNRESET', 'quic stream reset');
const errQuicStreamClosed = (): QuicMuxError => new QuicMuxError('ESTREAMCLOSED', 'quic stream closed');

export function isValidQuicFrameType(v: number): v is QuicFrameTypeValue {
  return v >= QuicFrameType.Cmd && v <= QuicFrameType.StreamCredit;
}

/** Credit charge for one STREAM_DATA frame (0 for empty, at least 1 KiB otherwise). */
export function quicStreamCreditCharge(byteLength: number): number {
  if (byteLength <= 0) return 0;
  return byteLength < QUIC_STREAM_CREDIT_MIN_CHARGE ? QUIC_STREAM_CREDIT_MIN_CHARGE : byteLength;
}

export function encodeQuicStreamCredit(streamId: number, grantBytes: number): Buffer {
  if (!Number.isInteger(grantBytes) || grantBytes <= 0 || grantBytes > 0xffffffff) {
    throw new QuicFramingError('invalid_credit', `invalid quic stream credit grant ${grantBytes}`);
  }
  const body = Buffer.allocUnsafe(4);
  body.writeUInt32BE(grantBytes >>> 0, 0);
  return encodeQuicFrame({ type: QuicFrameType.StreamCredit, streamId, body });
}

export function decodeQuicStreamCredit(body: Uint8Array): number | null {
  if (body.byteLength !== 4) return null;
  const view = new DataView(body.buffer, body.byteOffset, 4);
  const grant = view.getUint32(0, false);
  return grant > 0 ? grant : null;
}

/** Encodes one binary stdio frame with its 4-byte big-endian length prefix. */
export function encodeQuicFrame(frame: QuicStdioFrame): Buffer {
  if (!isValidQuicFrameType(frame.type)) {
    throw new QuicFramingError('unknown_frame_type', `invalid quic frame type 0x${Number(frame.type).toString(16)}`);
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffffffff) {
    throw new QuicFramingError('invalid_stream_id', `invalid quic streamId ${frame.streamId}`);
  }
  if (frame.body.byteLength > QUIC_MAX_FRAME_BODY) {
    throw new QuicFramingError('frame_too_large', `quic stdio body ${frame.body.byteLength} exceeds max ${QUIC_MAX_FRAME_BODY}`);
  }
  const totalLen = QUIC_HEADER_SIZE + frame.body.byteLength;
  const out = Buffer.allocUnsafe(QUIC_LENGTH_PREFIX_SIZE + totalLen);
  out.writeUInt32BE(totalLen >>> 0, 0);
  out[4] = frame.type;
  out.writeUInt32BE(frame.streamId >>> 0, 5);
  if (frame.body.byteLength > 0) {
    out.set(frame.body, QUIC_FRAME_OVERHEAD);
  }
  return out;
}

export function encodeQuicCommand(cmd: QuicCommand): Buffer {
  return encodeQuicFrame({ type: QuicFrameType.Cmd, streamId: 0, body: Buffer.from(JSON.stringify(cmd), 'utf8') });
}

export function encodeQuicEvent(ev: QuicEvent): Buffer {
  return encodeQuicFrame({ type: QuicFrameType.Event, streamId: 0, body: Buffer.from(JSON.stringify(ev), 'utf8') });
}

/** Incrementally decodes binary stdio frames from arbitrary pipe chunks. */
export class QuicFrameDecoder {
  private readonly chunks: Buffer[] = [];
  private offset = 0;
  private buffered = 0;
  readonly maxBody: number;

  constructor(maxBody: number = QUIC_MAX_FRAME_BODY) {
    if (!Number.isInteger(maxBody) || maxBody < 0 || maxBody > QUIC_MAX_FRAME_BODY) {
      throw new RangeError(`invalid maxBody ${maxBody}`);
    }
    this.maxBody = maxBody;
  }

  get pendingBytes(): number {
    return this.buffered;
  }

  push(chunk: Uint8Array, onFrame: (frame: QuicStdioFrame) => void): void {
    if (chunk.byteLength === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.chunks.push(buf);
    this.buffered += buf.length;

    while (this.buffered >= QUIC_LENGTH_PREFIX_SIZE) {
      const totalLen = this.peekU32BE();
      if (totalLen < QUIC_HEADER_SIZE) {
        throw new QuicFramingError('frame_too_short', `quic stdio frame length ${totalLen} < header size ${QUIC_HEADER_SIZE}`);
      }
      if (totalLen > QUIC_HEADER_SIZE + this.maxBody) {
        throw new QuicFramingError('frame_too_large', `quic stdio frame length ${totalLen} exceeds max ${QUIC_HEADER_SIZE + this.maxBody}`);
      }
      const wireLen = QUIC_LENGTH_PREFIX_SIZE + totalLen;
      if (this.buffered < wireLen) break;

      this.consume(QUIC_LENGTH_PREFIX_SIZE);
      const raw = this.consume(totalLen);
      const type = raw[0]!;
      if (!isValidQuicFrameType(type)) {
        throw new QuicFramingError('unknown_frame_type', `unknown quic stdio frame type 0x${type.toString(16)}`);
      }
      const streamId = raw.readUInt32BE(1);
      const body = raw.subarray(QUIC_HEADER_SIZE);
      onFrame({ type, streamId, body });
    }
  }

  private peekU32BE(): number {
    const first = this.chunks[0]!;
    const avail = first.length - this.offset;
    if (avail >= 4) {
      return first.readUInt32BE(this.offset);
    }
    const tmp = Buffer.allocUnsafe(4);
    let copied = 0;
    let idx = 0;
    let pos = this.offset;
    while (copied < 4) {
      const c = this.chunks[idx]!;
      const n = Math.min(4 - copied, c.length - pos);
      c.copy(tmp, copied, pos, pos + n);
      copied += n;
      idx++;
      pos = 0;
    }
    return tmp.readUInt32BE(0);
  }

  private consume(n: number): Buffer {
    if (n === 0) return EMPTY_BODY;
    const first = this.chunks[0]!;
    const avail = first.length - this.offset;
    if (avail >= n) {
      const out = first.subarray(this.offset, this.offset + n);
      this.offset += n;
      this.buffered -= n;
      if (this.offset === first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const c = this.chunks[0]!;
      const take = Math.min(n - copied, c.length - this.offset);
      c.copy(out, copied, this.offset, this.offset + take);
      copied += take;
      this.offset += take;
      this.buffered -= take;
      if (this.offset === c.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return out;
  }
}

/** Minimal stdio process handle (matches ChildProcess or an injectable test pair). */
export interface QuicHelperProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean | void;
  on?(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface QuicMuxOptions {
  /** Path to the native/quic helper executable (spawned on start()). */
  readonly binaryPath?: string;
  /** Additional CLI arguments when spawning binaryPath. */
  readonly args?: readonly string[];
  /** Environment passed when spawning binaryPath. */
  readonly env?: NodeJS.ProcessEnv;
  /** Already-spawned ChildProcess or injectable { stdin, stdout, kill } pair. */
  readonly process?: QuicHelperProcess;
  /** Custom process spawner invoked on start(). */
  readonly spawnProcess?: () => QuicHelperProcess;
  /** Maximum wait for initial `ready` event in ms (default 10_000; 0 disables). */
  readonly readyTimeoutMs?: number;
  /** Maximum wait for `openStream` reply in ms (default 15_000; 0 disables). */
  readonly openTimeoutMs?: number;
  /** Grace period after sending `shutdown` before killing the helper in ms (default 500). */
  readonly shutdownGraceMs?: number;
  /** Maximum unaccepted remote streams buffered before resetting new ones (default 512). */
  readonly acceptBacklog?: number;
  /** Maximum stdio frame body size in bytes (default 1 MiB). */
  readonly maxBodyBytes?: number;
  /** Initial per-stream bidirectional pipe byte credit window (default 4 MiB). */
  readonly streamCreditWindow?: number;
  /** Per-stream credit grant batch threshold (default min(256 KiB, max(1 KiB, window / 4))). */
  readonly streamCreditBatch?: number;
  /** Optional diagnostic callback for helper stderr lines. */
  readonly onStderr?: (line: string) => void;
  /** Optional callback for non-fatal session-level error events after connected. */
  readonly onError?: (err: QuicMuxError) => void;
}

export interface QuicReadyInfo {
  readonly version: number;
  readonly spkiSha256: string;
}

export interface QuicListenOptions {
  readonly bind?: string;
  readonly peerSpkiSha256: string;
  readonly token: string;
  readonly acceptTimeoutMs?: number;
  /** Local timeout waiting for the `listening` event in ms (default 10_000; 0 disables). */
  readonly listenTimeoutMs?: number;
}

export interface QuicConnectedInfo {
  readonly remoteAddr: string;
  readonly datagrams: boolean;
}

export interface QuicListenResult {
  readonly port: number;
  readonly addr: string;
  readonly spkiSha256: string;
  readonly connected: Promise<QuicConnectedInfo>;
}

export interface QuicDialOptions {
  readonly addr: string;
  readonly peerSpkiSha256: string;
  readonly token: string;
  /** Connect timeout in ms (forwarded to helper and enforced locally; default 30_000; 0 disables local timer). */
  readonly timeoutMs?: number;
}

interface Deferred<T> {
  resolve(value: T): void;
  reject(err: Error): void;
}

interface PendingOpen extends Deferred<QuicStream> {
  timer?: NodeJS.Timeout;
}

type Phase = 'init' | 'starting' | 'ready' | 'listening' | 'dialing' | 'connected' | 'closed';

/** Duplex stream adapter for one QUIC bidirectional stream over QuicMux. */
export class QuicStream extends Duplex implements MuxStream {
  readonly id: number;
  private readonly mux: QuicMux;
  private recvQueue: Array<{ buf: Buffer; charge: number }> = [];
  private pendingRecvCredit = 0;
  private sendCredit: number;
  private sendCreditWaiters: Array<() => void> = [];
  private reading = false;
  private localClosed = false;
  private remoteClosed = false;
  private localReset = false;
  private remoteReset = false;
  private muxClosed = false;

  constructor(mux: QuicMux, id: number) {
    super({ allowHalfOpen: true, readableHighWaterMark: QUIC_MAX_WRITE_CHUNK });
    this.mux = mux;
    this.id = id;
    this.sendCredit = mux.streamCreditWindow;
  }

  private wakeSendCredit(): void {
    const waiters = this.sendCreditWaiters;
    if (waiters.length === 0) return;
    this.sendCreditWaiters = [];
    for (const w of waiters) w();
  }

  private flushRecv(): void {
    let consumedCharge = 0;
    while (this.reading && this.recvQueue.length > 0) {
      const item = this.recvQueue.shift()!;
      consumedCharge += item.charge;
      this.reading = this.push(item.buf);
    }
    if (consumedCharge > 0) {
      this.pendingRecvCredit += consumedCharge;
      if (
        !this.remoteClosed &&
        !this.localReset &&
        !this.remoteReset &&
        !this.muxClosed &&
        !this.destroyed &&
        this.pendingRecvCredit >= this.mux.streamCreditBatch
      ) {
        const grant = this.pendingRecvCredit;
        this.pendingRecvCredit = 0;
        this.mux.sendStreamCredit(this.id, grant);
      }
    }
    if (this.recvQueue.length === 0 && this.reading && (this.remoteClosed || this.muxClosed)) {
      this.reading = false;
      this.push(null);
    }
  }

  override _read(): void {
    this.reading = true;
    this.flushRecv();
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    void this.writeAll(chunk).then(() => cb(), cb);
  }

  private async writeAll(chunk: Buffer): Promise<void> {
    if (chunk.length === 0) return;
    for (let off = 0; off < chunk.length; off += QUIC_MAX_WRITE_CHUNK) {
      const slice = chunk.subarray(off, Math.min(chunk.length, off + QUIC_MAX_WRITE_CHUNK));
      const charge = quicStreamCreditCharge(slice.length);
      while (this.sendCredit < charge) {
        if (this.remoteReset || this.localReset) throw errQuicReset();
        if (this.localClosed) throw errQuicStreamClosed();
        if (this.mux.closed || this.muxClosed) throw errQuicClosed();
        await new Promise<void>((r) => this.sendCreditWaiters.push(r));
      }
      if (this.remoteReset || this.localReset) throw errQuicReset();
      if (this.localClosed) throw errQuicStreamClosed();
      if (this.mux.closed || this.muxClosed) throw errQuicClosed();
      this.sendCredit -= charge;
      await this.mux.sendStreamData(this.id, slice);
    }
  }

  override _final(cb: (err?: Error | null) => void): void {
    if (!this.localClosed && !this.localReset && !this.remoteReset && !this.mux.closed && !this.muxClosed) {
      this.localClosed = true;
      this.mux.sendControlFrame(QuicFrameType.StreamFin, this.id);
      if (this.remoteClosed) this.mux.forgetStream(this.id);
    } else {
      this.localClosed = true;
    }
    this.wakeSendCredit();
    cb();
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.recvQueue = [];
    this.pendingRecvCredit = 0;

    const cleanlyFinished = this.localClosed && this.remoteClosed;
    if (!this.localReset && !this.remoteReset && !this.mux.closed && !this.muxClosed && (err != null || !cleanlyFinished)) {
      this.localReset = true;
      this.mux.sendControlFrame(QuicFrameType.StreamReset, this.id);
    }
    this.mux.forgetStream(this.id);
    this.wakeSendCredit();
    cb(err);
  }

  /** @internal */
  onRemoteCredit(grantBytes: number): void {
    if (this.localClosed || this.localReset || this.remoteReset || this.muxClosed || this.destroyed) return;
    if (grantBytes <= 0) return;
    this.sendCredit += grantBytes;
    this.wakeSendCredit();
  }

  /** @internal */
  onRemoteData(data: Uint8Array): void {
    if (this.remoteClosed || this.remoteReset || this.muxClosed || this.destroyed) return;
    if (data.byteLength === 0) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.recvQueue.push({ buf, charge: quicStreamCreditCharge(buf.length) });
    this.flushRecv();
  }

  /** @internal */
  onRemoteFin(): void {
    if (this.remoteClosed || this.remoteReset || this.muxClosed || this.destroyed) return;
    this.remoteClosed = true;
    if (this.localClosed) this.mux.forgetStream(this.id);
    this.flushRecv();
  }

  /** @internal */
  onRemoteReset(unaccepted: boolean): void {
    if (this.remoteReset || this.destroyed) return;
    this.remoteReset = true;
    this.recvQueue = [];
    this.pendingRecvCredit = 0;
    this.mux.forgetStream(this.id);
    this.wakeSendCredit();
    this.destroy(unaccepted ? undefined : errQuicReset());
  }

  /** @internal */
  forceClose(): void {
    if (this.muxClosed) return;
    this.muxClosed = true;
    this.recvQueue = [];
    this.pendingRecvCredit = 0;
    this.wakeSendCredit();
    if (!this.destroyed) this.destroy();
  }
}

export class QuicMux implements StreamMux {
  readonly kind = 'quic' as const;

  private readonly opts: QuicMuxOptions;
  private readonly readyTimeoutMs: number;
  private readonly openTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly acceptBacklog: number;
  private readonly maxBodyBytes: number;
  readonly streamCreditWindow: number;
  readonly streamCreditBatch: number;
  private readonly decoder: QuicFrameDecoder;

  private proc: QuicHelperProcess | null = null;
  private phase: Phase = 'init';
  private _closed = false;
  private closeErr?: Error;
  private exited = false;
  private stdoutEnded = false;
  private stdinBlocked = false;

  private _localSpkiSha256 = '';
  private _remoteAddr = '';
  private _datagrams = false;
  private earlyReady: QuicReadyInfo | null = null;

  private startPromise: Promise<QuicReadyInfo> | null = null;
  private pendingReady: Deferred<QuicReadyInfo> | null = null;
  private readyTimer?: NodeJS.Timeout;

  private pendingListen: Deferred<{ port: number; addr: string; spkiSha256: string }> | null = null;
  private listenTimer?: NodeJS.Timeout;
  private listenReturned = false;

  private pendingConnect: Deferred<QuicConnectedInfo> | null = null;
  private connectTimer?: NodeJS.Timeout;
  private earlyConnected: QuicConnectedInfo | null = null;

  private nextReqId = 0;
  private readonly pendingOpens = new Map<number, PendingOpen>();
  private readonly streams = new Map<number, QuicStream>();
  private acceptQueue: QuicStream[] = [];
  private acceptWaiters: Array<Deferred<QuicStream>> = [];
  private stdinDrainWaiters: Array<Deferred<void>> = [];
  private closeListeners: Array<(err?: Error) => void> = [];
  private readonly datagramListeners = new Set<(data: Uint8Array) => void>();

  private killTimer?: NodeJS.Timeout;
  private exitTimer?: NodeJS.Timeout;

  constructor(opts: QuicMuxOptions) {
    if (!opts.process && !opts.spawnProcess && !opts.binaryPath) {
      throw new QuicMuxError('invalid_config', 'QuicMux requires process, spawnProcess, or binaryPath');
    }
    this.opts = opts;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.openTimeoutMs = opts.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.acceptBacklog = opts.acceptBacklog ?? DEFAULT_ACCEPT_BACKLOG;
    this.maxBodyBytes = opts.maxBodyBytes ?? QUIC_MAX_FRAME_BODY;
    this.streamCreditWindow = Math.max(QUIC_STREAM_CREDIT_MIN_CHARGE, opts.streamCreditWindow ?? QUIC_STREAM_CREDIT_INITIAL);
    const defaultBatch = Math.min(
      QUIC_STREAM_CREDIT_BATCH,
      Math.max(QUIC_STREAM_CREDIT_MIN_CHARGE, Math.floor(this.streamCreditWindow / 4)),
    );
    this.streamCreditBatch = Math.max(QUIC_STREAM_CREDIT_MIN_CHARGE, opts.streamCreditBatch ?? defaultBatch);
    this.decoder = new QuicFrameDecoder(this.maxBodyBytes);

    if (opts.process) {
      this.attachProcess(opts.process);
    }
  }

  get closed(): boolean {
    return this._closed;
  }

  get localSpkiSha256(): string {
    return this._localSpkiSha256;
  }

  get remoteAddr(): string {
    return this._remoteAddr;
  }

  get datagramsEnabled(): boolean {
    return this._datagrams;
  }

  get numStreams(): number {
    return this.streams.size;
  }

  /** Spawns (if needed) and waits for the helper's `ready` event, capturing localSpkiSha256. */
  start(): Promise<QuicReadyInfo> {
    if (this._closed) return Promise.reject(this.closeErr ?? errQuicClosed());
    if (this.earlyReady && this.phase !== 'init' && this.phase !== 'starting') {
      return Promise.resolve(this.earlyReady);
    }
    if (this.startPromise) return this.startPromise;

    if (!this.proc) {
      try {
        const proc = this.spawnHelper();
        this.attachProcess(proc);
      } catch (e) {
        const err = e instanceof Error ? e : new QuicMuxError('spawn_failed', String(e));
        this.shutdown(err, { sendShutdown: false, killNow: true });
        return Promise.reject(err);
      }
    }

    if (this.earlyReady) {
      this.phase = 'ready';
      this.startPromise = Promise.resolve(this.earlyReady);
      return this.startPromise;
    }

    this.phase = 'starting';
    this.startPromise = new Promise<QuicReadyInfo>((resolve, reject) => {
      this.pendingReady = { resolve, reject };
      if (this.readyTimeoutMs > 0) {
        this.readyTimer = setTimeout(() => {
          this.shutdown(new QuicMuxError('timeout', 'quic helper ready timed out'), { sendShutdown: false, killNow: true });
        }, this.readyTimeoutMs);
        this.readyTimer.unref?.();
      }
    });
    return this.startPromise;
  }

  /** Instructs the helper to bind UDP and wait for one authenticated peer. */
  async listen(opts: QuicListenOptions): Promise<QuicListenResult> {
    if (this._closed) throw this.closeErr ?? errQuicClosed();
    if (this.phase !== 'ready') {
      throw new QuicMuxError('invalid_state', `cannot listen in state ${this.phase}`);
    }
    this.phase = 'listening';
    this.listenReturned = false;
    this.earlyConnected = null;

    let resolveConnect!: (info: QuicConnectedInfo) => void;
    let rejectConnect!: (err: Error) => void;
    const connected = new Promise<QuicConnectedInfo>((resolve, reject) => {
      resolveConnect = resolve;
      rejectConnect = reject;
    });
    this.pendingConnect = { resolve: resolveConnect, reject: rejectConnect };

    const listenTimeoutMs = opts.listenTimeoutMs ?? DEFAULT_LISTEN_TIMEOUT_MS;
    const listening = new Promise<{ port: number; addr: string; spkiSha256: string }>((resolve, reject) => {
      this.pendingListen = { resolve, reject };
      if (listenTimeoutMs > 0) {
        this.listenTimer = setTimeout(() => {
          this.shutdown(new QuicMuxError('timeout', 'quic listen timed out'), { sendShutdown: false, killNow: true });
        }, listenTimeoutMs);
        this.listenTimer.unref?.();
      }
    });

    const cmd: QuicCommand = {
      op: 'listen',
      ...(opts.bind !== undefined ? { bind: opts.bind } : {}),
      peerSpkiSha256: opts.peerSpkiSha256,
      token: opts.token,
      ...(opts.acceptTimeoutMs !== undefined ? { acceptTimeoutMs: opts.acceptTimeoutMs } : {}),
    };
    this.writeRaw(encodeQuicCommand(cmd));

    try {
      const bound = await listening;
      this.listenReturned = true;
      if (!this.earlyConnected && this.pendingConnect && opts.acceptTimeoutMs !== undefined && opts.acceptTimeoutMs > 0) {
        this.connectTimer = setTimeout(() => {
          this.shutdown(new QuicMuxError('timeout', 'quic accept timed out'), { sendShutdown: false, killNow: true });
        }, opts.acceptTimeoutMs);
        this.connectTimer.unref?.();
      }
      return {
        port: bound.port,
        addr: bound.addr,
        spkiSha256: bound.spkiSha256,
        connected,
      };
    } catch (e) {
      // Caller never received `connected`; suppress unhandled rejection if it was also rejected.
      connected.catch(() => {});
      throw e;
    }
  }

  /** Dials a peer QUIC endpoint and resolves once the authenticated handshake completes. */
  async dial(opts: QuicDialOptions): Promise<QuicConnectedInfo> {
    if (this._closed) throw this.closeErr ?? errQuicClosed();
    if (this.phase !== 'ready') {
      throw new QuicMuxError('invalid_state', `cannot dial in state ${this.phase}`);
    }
    this.phase = 'dialing';
    this.listenReturned = true;

    const timeoutMs = opts.timeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS;
    const connected = new Promise<QuicConnectedInfo>((resolve, reject) => {
      this.pendingConnect = { resolve, reject };
      if (timeoutMs > 0) {
        this.connectTimer = setTimeout(() => {
          this.shutdown(new QuicMuxError('timeout', 'quic dial timed out'), { sendShutdown: false, killNow: true });
        }, timeoutMs);
        this.connectTimer.unref?.();
      }
    });

    const cmd: QuicCommand = {
      op: 'dial',
      addr: opts.addr,
      peerSpkiSha256: opts.peerSpkiSha256,
      token: opts.token,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    };
    this.writeRaw(encodeQuicCommand(cmd));

    return await connected;
  }

  open(): Promise<QuicStream> {
    if (this._closed) return Promise.reject(this.closeErr ?? errQuicClosed());
    if (this.phase !== 'connected') {
      return Promise.reject(new QuicMuxError('not_connected', `cannot open stream in state ${this.phase}`));
    }
    const reqId = ++this.nextReqId;
    return new Promise<QuicStream>((resolve, reject) => {
      const entry: PendingOpen = { resolve, reject };
      if (this.openTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pendingOpens.delete(reqId)) return;
          reject(new QuicMuxError('timeout', `quic openStream ${reqId} timed out`));
        }, this.openTimeoutMs);
        entry.timer.unref?.();
      }
      this.pendingOpens.set(reqId, entry);
      this.writeRaw(encodeQuicCommand({ op: 'openStream', reqId }));
    });
  }

  accept(): Promise<QuicStream> {
    const s = this.acceptQueue.shift();
    if (s) return Promise.resolve(s);
    if (this._closed) return Promise.reject(this.closeErr ?? errQuicClosed());
    return new Promise<QuicStream>((resolve, reject) => {
      this.acceptWaiters.push({ resolve, reject });
    });
  }

  sendDatagram(data: Uint8Array): boolean {
    if (this._closed || this.phase !== 'connected' || !this._datagrams) return false;
    if (data.byteLength > this.maxBodyBytes) return false;
    if (!this.proc || this.proc.stdin.destroyed || this.proc.stdin.writableEnded) return false;
    this.writeRaw(encodeQuicFrame({ type: QuicFrameType.Datagram, streamId: 0, body: data }));
    return true;
  }

  onDatagram(fn: (data: Uint8Array) => void): () => void {
    this.datagramListeners.add(fn);
    return () => {
      this.datagramListeners.delete(fn);
    };
  }

  onClose(fn: (err?: Error) => void): void {
    if (this._closed) fn(this.closeErr);
    else this.closeListeners.push(fn);
  }

  close(): void {
    this.shutdown(undefined, { sendShutdown: true, killNow: false });
  }

  /** @internal */
  async sendStreamData(streamId: number, data: Uint8Array): Promise<void> {
    while (this.stdinBlocked && !this._closed) {
      await this.waitStdinDrain();
    }
    if (this._closed) throw this.closeErr ?? errQuicClosed();
    const frame = encodeQuicFrame({ type: QuicFrameType.StreamData, streamId, body: data });
    if (!this.writeRaw(frame)) {
      this.stdinBlocked = true;
    }
  }

  /** @internal */
  sendControlFrame(type: typeof QuicFrameType.StreamFin | typeof QuicFrameType.StreamReset, streamId: number): void {
    if (this._closed) return;
    this.writeRaw(encodeQuicFrame({ type, streamId, body: EMPTY_BODY }));
  }

  /** @internal */
  sendStreamCredit(streamId: number, grantBytes: number): void {
    if (this._closed || grantBytes <= 0) return;
    this.writeRaw(encodeQuicStreamCredit(streamId, grantBytes));
  }

  /** @internal */
  forgetStream(id: number): void {
    this.streams.delete(id);
  }

  private waitStdinDrain(): Promise<void> {
    if (!this.stdinBlocked) return Promise.resolve();
    if (this._closed) return Promise.reject(this.closeErr ?? errQuicClosed());
    return new Promise<void>((resolve, reject) => {
      this.stdinDrainWaiters.push({ resolve, reject });
    });
  }

  private writeRaw(buf: Buffer): boolean {
    if (!this.proc || this.proc.stdin.destroyed || this.proc.stdin.writableEnded) return false;
    try {
      const ok = this.proc.stdin.write(buf);
      if (!ok) this.stdinBlocked = true;
      return ok;
    } catch {
      return false;
    }
  }

  private spawnHelper(): QuicHelperProcess {
    if (this.opts.spawnProcess) return this.opts.spawnProcess();
    const child = spawn(this.opts.binaryPath!, [...(this.opts.args ?? [])], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: this.opts.env ?? process.env,
    });
    if (!child.stdin || !child.stdout) {
      child.kill();
      throw new QuicMuxError('spawn_failed', 'quic helper missing stdin/stdout pipes');
    }
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      kill: (sig) => child.kill(sig),
      on: (event, listener) => child.on(event as never, listener as never),
    };
  }

  private attachProcess(proc: QuicHelperProcess): void {
    this.proc = proc;

    proc.stdin.on('drain', () => {
      this.stdinBlocked = false;
      const w = this.stdinDrainWaiters;
      this.stdinDrainWaiters = [];
      for (const d of w) d.resolve();
    });
    proc.stdin.on('error', (err) => {
      if (!this._closed) {
        this.shutdown(err instanceof Error ? err : new QuicMuxError('stdin_error', String(err)), {
          sendShutdown: false,
          killNow: true,
        });
      }
    });

    proc.stdout.on('data', (chunk: Buffer | Uint8Array) => {
      if (this._closed) return;
      try {
        this.decoder.push(chunk, (frame) => this.handleFrame(frame));
      } catch (e) {
        const err = e instanceof Error ? e : new QuicMuxError('protocol_error', String(e));
        this.shutdown(err, { sendShutdown: false, killNow: true });
      }
    });
    proc.stdout.on('end', () => {
      this.stdoutEnded = true;
      clearTimeout(this.exitTimer);
      if (!this._closed) {
        this.shutdown(new QuicMuxError('helper_exited', 'quic helper stdout ended'), { sendShutdown: false, killNow: false });
      }
    });
    proc.stdout.on('close', () => {
      this.stdoutEnded = true;
      clearTimeout(this.exitTimer);
      if (!this._closed) {
        this.shutdown(new QuicMuxError('helper_exited', 'quic helper stdout closed'), { sendShutdown: false, killNow: false });
      }
    });
    proc.stdout.on('error', (err) => {
      if (!this._closed) {
        this.shutdown(err instanceof Error ? err : new QuicMuxError('stdout_error', String(err)), {
          sendShutdown: false,
          killNow: true,
        });
      }
    });

    if (proc.stderr) {
      if (this.opts.onStderr) {
        const onStderr = this.opts.onStderr;
        let carry = '';
        proc.stderr.on('data', (chunk: Buffer | string) => {
          carry += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          if (carry.length > MAX_STDERR_LINE_BYTES) carry = carry.slice(-MAX_STDERR_LINE_BYTES);
          for (;;) {
            const nl = carry.indexOf('\n');
            if (nl < 0) break;
            onStderr(carry.slice(0, nl).replace(/\r$/, ''));
            carry = carry.slice(nl + 1);
          }
        });
        proc.stderr.on('end', () => {
          if (carry.length > 0) {
            onStderr(carry.replace(/\r$/, ''));
            carry = '';
          }
        });
      } else {
        proc.stderr.resume();
      }
    }

    proc.on?.('error', (err) => {
      this.exited = true;
      clearTimeout(this.killTimer);
      clearTimeout(this.exitTimer);
      if (!this._closed) {
        this.shutdown(err, { sendShutdown: false, killNow: false });
      }
    });

    proc.on?.('exit', (code, sig) => {
      this.exited = true;
      clearTimeout(this.killTimer);
      if (this._closed) return;
      const why = sig ? `signal ${sig}` : `code ${code ?? 'unknown'}`;
      if (this.stdoutEnded) {
        this.shutdown(new QuicMuxError('helper_exited', `quic helper exited (${why})`), { sendShutdown: false, killNow: false });
        return;
      }
      // Allow any final buffered stdout frames (e.g. error/closed event) to drain before closing.
      this.exitTimer = setTimeout(() => {
        if (!this._closed) {
          this.shutdown(new QuicMuxError('helper_exited', `quic helper exited (${why})`), { sendShutdown: false, killNow: false });
        }
      }, EXIT_DRAIN_GRACE_MS);
      this.exitTimer.unref?.();
    });
  }

  private handleFrame(frame: QuicStdioFrame): void {
    if (this._closed) return;
    switch (frame.type) {
      case QuicFrameType.Event:
        this.handleEvent(frame.body);
        break;
      case QuicFrameType.StreamData: {
        const s = this.streams.get(frame.streamId);
        if (s) s.onRemoteData(frame.body);
        break;
      }
      case QuicFrameType.StreamFin: {
        const s = this.streams.get(frame.streamId);
        if (s) s.onRemoteFin();
        break;
      }
      case QuicFrameType.StreamReset: {
        const s = this.streams.get(frame.streamId);
        if (s) {
          const idx = this.acceptQueue.indexOf(s);
          const unaccepted = idx >= 0;
          if (unaccepted) this.acceptQueue.splice(idx, 1);
          s.onRemoteReset(unaccepted);
        }
        break;
      }
      case QuicFrameType.Datagram: {
        if (this.datagramListeners.size > 0) {
          const copy = frame.body;
          for (const fn of [...this.datagramListeners]) fn(copy);
        }
        break;
      }
      case QuicFrameType.StreamCredit: {
        const grant = decodeQuicStreamCredit(frame.body);
        if (grant === null) {
          throw new QuicFramingError('invalid_credit', `invalid STREAM_CREDIT frame for stream ${frame.streamId}`);
        }
        const s = this.streams.get(frame.streamId);
        if (s) s.onRemoteCredit(grant);
        break;
      }
      default:
        throw new QuicFramingError('unexpected_frame_type', `unexpected frame type 0x${frame.type.toString(16)} from helper`);
    }
  }

  private handleEvent(body: Uint8Array): void {
    let ev: QuicEvent;
    try {
      ev = JSON.parse(Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8')) as QuicEvent;
    } catch (e) {
      throw new QuicFramingError('invalid_json', `invalid quic event JSON: ${(e as Error).message}`);
    }
    if (!ev || typeof ev !== 'object' || typeof ev.event !== 'string') {
      throw new QuicFramingError('invalid_event', 'quic event missing event field');
    }

    switch (ev.event) {
      case 'ready': {
        if (ev.version !== QUIC_PROTOCOL_VERSION || typeof ev.spkiSha256 !== 'string' || ev.spkiSha256.length === 0) {
          throw new QuicFramingError('invalid_ready', `invalid quic ready event (version=${String(ev.version)})`);
        }
        clearTimeout(this.readyTimer);
        this.readyTimer = undefined;
        this._localSpkiSha256 = ev.spkiSha256;
        const info: QuicReadyInfo = { version: ev.version, spkiSha256: ev.spkiSha256 };
        this.earlyReady = info;
        if (this.phase === 'init' || this.phase === 'starting') {
          this.phase = 'ready';
        }
        const pending = this.pendingReady;
        this.pendingReady = null;
        pending?.resolve(info);
        break;
      }

      case 'listening': {
        clearTimeout(this.listenTimer);
        this.listenTimer = undefined;
        if (typeof ev.spkiSha256 === 'string' && ev.spkiSha256.length > 0) {
          this._localSpkiSha256 = ev.spkiSha256;
        }
        const pending = this.pendingListen;
        this.pendingListen = null;
        pending?.resolve({ port: ev.port, addr: ev.addr, spkiSha256: ev.spkiSha256 });
        break;
      }

      case 'connected': {
        clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        this.phase = 'connected';
        this._remoteAddr = ev.remoteAddr;
        this._datagrams = Boolean(ev.datagrams);
        const info: QuicConnectedInfo = { remoteAddr: ev.remoteAddr, datagrams: this._datagrams };
        this.earlyConnected = info;
        const pending = this.pendingConnect;
        this.pendingConnect = null;
        pending?.resolve(info);
        break;
      }

      case 'streamOpened': {
        if (ev.initiator === 'local') {
          const reqId = ev.reqId;
          const pending = reqId !== undefined ? this.pendingOpens.get(reqId) : undefined;
          if (!pending) {
            // Timed-out or unknown local openStream: reset so helper releases it.
            this.sendControlFrame(QuicFrameType.StreamReset, ev.streamId);
            return;
          }
          this.pendingOpens.delete(reqId!);
          clearTimeout(pending.timer);
          const s = new QuicStream(this, ev.streamId);
          this.streams.set(ev.streamId, s);
          pending.resolve(s);
          return;
        }
        if (ev.initiator === 'remote') {
          if (this.streams.has(ev.streamId)) {
            throw new QuicFramingError('duplicate_stream', `duplicate remote streamId ${ev.streamId}`);
          }
          const s = new QuicStream(this, ev.streamId);
          this.streams.set(ev.streamId, s);
          const waiter = this.acceptWaiters.shift();
          if (waiter) {
            waiter.resolve(s);
            return;
          }
          if (this.acceptQueue.length >= this.acceptBacklog) {
            this.streams.delete(ev.streamId);
            this.sendControlFrame(QuicFrameType.StreamReset, ev.streamId);
            s.forceClose();
            return;
          }
          this.acceptQueue.push(s);
        }
        break;
      }

      case 'error': {
        const err = new QuicMuxError(ev.code || 'helper_error', ev.message || 'quic helper error');
        if (ev.reqId !== undefined) {
          const pending = this.pendingOpens.get(ev.reqId);
          if (pending) {
            this.pendingOpens.delete(ev.reqId);
            clearTimeout(pending.timer);
            pending.reject(err);
            return;
          }
        }
        if (this.phase === 'init' || this.phase === 'starting' || this.phase === 'listening' || this.phase === 'dialing') {
          this.shutdown(err, { sendShutdown: false, killNow: true });
          return;
        }
        this.opts.onError?.(err);
        break;
      }

      case 'closed': {
        const err = errQuicClosed(ev.reason);
        this.shutdown(err, { sendShutdown: false, killNow: false });
        break;
      }
    }
  }

  private killChild(): void {
    clearTimeout(this.killTimer);
    this.killTimer = undefined;
    if (this.exited || !this.proc) return;
    try {
      this.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private shutdown(err: Error | undefined, o: { sendShutdown: boolean; killNow: boolean }): void {
    if (this._closed) return;
    this._closed = true;
    this.phase = 'closed';
    this.closeErr = err;

    clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
    clearTimeout(this.listenTimer);
    this.listenTimer = undefined;
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    clearTimeout(this.exitTimer);
    this.exitTimer = undefined;

    if (this.proc) {
      if (o.sendShutdown && !this.proc.stdin.destroyed && !this.proc.stdin.writableEnded) {
        this.writeRaw(encodeQuicCommand({ op: 'shutdown' }));
        try {
          this.proc.stdin.end();
        } catch {
          // ignore
        }
      }
      if (!this.exited) {
        if (o.killNow || this.shutdownGraceMs <= 0) {
          this.killChild();
        } else {
          this.killTimer = setTimeout(() => this.killChild(), this.shutdownGraceMs);
          this.killTimer.unref?.();
        }
      }
    }

    const reason = err ?? errQuicClosed();

    const ready = this.pendingReady;
    this.pendingReady = null;
    ready?.reject(reason);

    const listen = this.pendingListen;
    this.pendingListen = null;
    listen?.reject(reason);

    const connect = this.pendingConnect;
    this.pendingConnect = null;
    if (connect && this.listenReturned) {
      connect.reject(reason);
    }

    for (const [, p] of this.pendingOpens) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pendingOpens.clear();

    const acceptWaiters = this.acceptWaiters;
    this.acceptWaiters = [];
    for (const w of acceptWaiters) w.reject(reason);

    const drainWaiters = this.stdinDrainWaiters;
    this.stdinDrainWaiters = [];
    for (const d of drainWaiters) d.reject(reason);

    for (const s of [...this.streams.values()]) s.forceClose();
    this.streams.clear();
    for (const s of this.acceptQueue) s.forceClose();
    this.acceptQueue = [];

    this.datagramListeners.clear();

    const closeListeners = this.closeListeners;
    this.closeListeners = [];
    for (const fn of closeListeners) fn(err);
  }
}
