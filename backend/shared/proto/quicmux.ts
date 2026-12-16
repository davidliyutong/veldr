// @state quic-session | Hub or node helper and stream ID | handshake, FIN, reset or helper exit | negotiate a fresh transport over SSH | retire both directions and pending writes | Native QUIC helper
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
import { LENGTH_PREFIX_BYTES, LengthPrefixedFrames } from './lengthPrefix.ts';
import type { MuxStream, StreamMux } from './mux.ts';

export const QUIC_PROTOCOL_VERSION = 1;
export const QUIC_LENGTH_PREFIX_SIZE = LENGTH_PREFIX_BYTES;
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

export class QuicFrameDecoder extends LengthPrefixedFrames<QuicStdioFrame> {
  readonly maxBody: number;

  constructor(maxBody: number = QUIC_MAX_FRAME_BODY) {
    super();
    if (!Number.isInteger(maxBody) || maxBody < 0 || maxBody > QUIC_MAX_FRAME_BODY) {
      throw new RangeError(`invalid maxBody ${maxBody}`);
    }
    this.maxBody = maxBody;
  }

  protected checkLength(totalLen: number): void {
    if (totalLen < QUIC_HEADER_SIZE) {
      throw new QuicFramingError('frame_too_short', `quic stdio frame length ${totalLen} < header size ${QUIC_HEADER_SIZE}`);
    }
    if (totalLen > QUIC_HEADER_SIZE + this.maxBody) {
      throw new QuicFramingError('frame_too_large', `quic stdio frame length ${totalLen} exceeds max ${QUIC_HEADER_SIZE + this.maxBody}`);
    }
  }

  protected decode(raw: Buffer): QuicStdioFrame {
    const type = raw[0]!;
    if (!isValidQuicFrameType(type)) {
      throw new QuicFramingError('unknown_frame_type', `unknown quic stdio frame type 0x${type.toString(16)}`);
    }
    const streamId = raw.readUInt32BE(1);
    const body = raw.subarray(QUIC_HEADER_SIZE);
    return { type, streamId, body };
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

type Phase =
  | { kind: 'init' | 'ready' | 'connected' }
  | { kind: 'starting'; request: PromiseWithResolvers<QuicReadyInfo> }
  | { kind: 'binding'; request: PromiseWithResolvers<QuicListenResult>; acceptTimeoutMs?: number }
  | { kind: 'listening' | 'dialing'; request: PromiseWithResolvers<QuicConnectedInfo> }
  | { kind: 'closed'; error?: Error };

type StreamState = 'open' | 'sent-fin' | 'received-fin' | 'finished' | 'reset';

/** Duplex stream adapter for one QUIC bidirectional stream over QuicMux. */
export class QuicStream extends Duplex implements MuxStream {
  readonly id: number;
  private readonly mux: QuicMux;
  private state: StreamState = 'open';
  private readonly recvQueue: Buffer[] = [];
  private pendingRecvCredit = 0;
  private sendCredit: number;
  private reading = false;
  // Duplex serializes _write calls, so only the current write can be blocked.
  private resumeWrite?: () => void;

  constructor(mux: QuicMux, id: number) {
    super({ allowHalfOpen: true, readableHighWaterMark: QUIC_MAX_WRITE_CHUNK });
    this.mux = mux;
    this.id = id;
    this.sendCredit = mux.streamCreditWindow;
  }

  private get canReceive(): boolean {
    return !this.destroyed && (this.state === 'open' || this.state === 'sent-fin');
  }

  private get canSend(): boolean {
    return !this.destroyed && (this.state === 'open' || this.state === 'received-fin');
  }

  private wakeWriter(): void {
    const resume = this.resumeWrite;
    this.resumeWrite = undefined;
    resume?.();
  }

  private flushRecv(): void {
    while (this.reading && this.recvQueue.length) {
      const buf = this.recvQueue.shift()!;
      this.pendingRecvCredit += quicStreamCreditCharge(buf.length);
      this.reading = this.push(buf);
    }
    if (this.destroyed || this.state === 'reset') return;
    const remaining = this.mux.streamCreditWindow - this.pendingRecvCredit;
    if (this.canReceive && (this.pendingRecvCredit >= this.mux.streamCreditBatch || remaining < QUIC_STREAM_CREDIT_MIN_CHARGE)) {
      const grant = this.pendingRecvCredit;
      this.pendingRecvCredit = 0;
      this.mux.sendStreamCredit(this.id, grant);
    }
    if (!this.canReceive && !this.recvQueue.length && this.reading) {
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
    let off = 0;
    while (off < chunk.length) {
      if (this.state === 'reset') throw errQuicReset();
      if (this.mux.closed) throw errQuicClosed();
      if (!this.canSend) throw errQuicStreamClosed();
      if (this.sendCredit < QUIC_STREAM_CREDIT_MIN_CHARGE) {
        await new Promise<void>((resume) => (this.resumeWrite = resume));
        continue;
      }
      const size = Math.min(chunk.length - off, QUIC_MAX_WRITE_CHUNK, this.sendCredit);
      this.sendCredit -= quicStreamCreditCharge(size);
      await this.mux.sendStreamData(this, chunk.subarray(off, off + size));
      off += size;
    }
  }

  override _final(cb: (err?: Error | null) => void): void {
    if (this.canSend && !this.mux.closed) {
      this.state = this.state === 'received-fin' ? 'finished' : 'sent-fin';
      this.mux.sendControlFrame(QuicFrameType.StreamFin, this.id);
      if (this.state === 'finished') this.mux.forgetStream(this);
    }
    cb();
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    const reset = !this.mux.closed && this.state !== 'reset' && this.state !== 'finished';
    if (reset) this.state = 'reset';
    this.recvQueue.length = 0;
    this.pendingRecvCredit = 0;
    if (reset || this.mux.closed) this.mux.forgetStream(this);
    this.wakeWriter();
    if (reset) this.mux.sendControlFrame(QuicFrameType.StreamReset, this.id);
    cb(err);
  }

  /** @internal */
  onRemoteCredit(grantBytes: number): void {
    if (!this.canSend || grantBytes <= 0) return;
    this.sendCredit = Math.min(this.mux.streamCreditWindow, this.sendCredit + grantBytes);
    this.wakeWriter();
  }

  /** @internal */
  onRemoteData(data: Uint8Array): void {
    if (!this.canReceive || !data.byteLength) return;
    this.recvQueue.push(Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    this.flushRecv();
  }

  /** @internal */
  onRemoteFin(): void {
    if (!this.canReceive) return;
    this.state = this.state === 'sent-fin' ? 'finished' : 'received-fin';
    if (this.state === 'finished') this.mux.forgetStream(this);
    this.flushRecv();
  }

  /** @internal */
  onRemoteReset(unaccepted: boolean): void {
    if (this.state === 'reset' || this.destroyed) return;
    this.state = 'reset';
    this.mux.forgetStream(this);
    if (unaccepted) this.destroy();
    else if (this.listenerCount('error')) this.destroy(errQuicReset());
    else {
      // OPEN and RESET may share a pipe read. Give the awaiting caller the
      // same chance to install an error listener as on yamux.
      queueMicrotask(() => {
        if (!this.destroyed) this.destroy(this.listenerCount('error') ? errQuicReset() : undefined);
      });
    }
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

  private proc?: QuicHelperProcess;
  private phase: Phase = { kind: 'init' };
  private deadline?: NodeJS.Timeout;
  private _localSpkiSha256 = '';
  private remote?: QuicConnectedInfo;

  private nextReqId = 0;
  private readonly pendingOpens = new Map<number, PendingOpen>();
  private readonly streams = new Map<number, QuicStream>();
  private readonly acceptQueue: QuicStream[] = [];
  private readonly acceptWaiters: Array<Deferred<QuicStream>> = [];
  // A blocked pipe has at most one pending write per live stream.
  private blocked?: Map<QuicStream, Deferred<void>>;
  private readonly closeListeners: Array<(err?: Error) => void> = [];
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
    return this.phase.kind === 'closed';
  }

  get localSpkiSha256(): string {
    return this._localSpkiSha256;
  }

  get remoteAddr(): string {
    return this.remote?.remoteAddr ?? '';
  }

  get datagramsEnabled(): boolean {
    return this.remote?.datagrams ?? false;
  }

  get numStreams(): number {
    return this.streams.size;
  }

  private transition(next: Phase, timeoutMs = 0): void {
    clearTimeout(this.deadline);
    this.deadline = undefined;
    this.phase = next;
    if (timeoutMs > 0 && 'request' in next) {
      const operation = { starting: 'ready', binding: 'listen', listening: 'accept', dialing: 'dial' }[next.kind];
      this.deadline = setTimeout(() => {
        if (this.phase === next) this.shutdown(new QuicMuxError('timeout', `quic ${operation} timed out`));
      }, timeoutMs);
      this.deadline.unref?.();
    }
  }

  /** Spawns (if needed) and waits for the helper's ready event. */
  start(): Promise<QuicReadyInfo> {
    const phase = this.phase;
    if (phase.kind === 'closed') return Promise.reject(phase.error ?? errQuicClosed());
    if (phase.kind === 'starting') return phase.request.promise;
    if (phase.kind !== 'init') return Promise.resolve({ version: QUIC_PROTOCOL_VERSION, spkiSha256: this.localSpkiSha256 });

    const request = Promise.withResolvers<QuicReadyInfo>();
    this.transition({ kind: 'starting', request }, this.readyTimeoutMs);
    if (!this.proc) {
      try {
        this.attachProcess(this.spawnHelper());
      } catch (e) {
        this.shutdown(e instanceof Error ? e : new QuicMuxError('spawn_failed', String(e)));
      }
    }
    return request.promise;
  }

  private requireReady(operation: string): void {
    if (this.phase.kind === 'closed') throw this.phase.error ?? errQuicClosed();
    if (this.phase.kind !== 'ready') throw new QuicMuxError('invalid_state', `cannot ${operation} in state ${this.phase.kind}`);
  }

  /** Instructs the helper to bind UDP and wait for one authenticated peer. */
  async listen(opts: QuicListenOptions): Promise<QuicListenResult> {
    this.requireReady('listen');
    const { listenTimeoutMs = DEFAULT_LISTEN_TIMEOUT_MS, bind, peerSpkiSha256, token, acceptTimeoutMs } = opts;
    const frame = encodeQuicCommand({ op: 'listen', bind, peerSpkiSha256, token, acceptTimeoutMs });
    const request = Promise.withResolvers<QuicListenResult>();
    this.transition({ kind: 'binding', request, acceptTimeoutMs }, listenTimeoutMs);
    this.writeRaw(frame);
    return request.promise;
  }

  /** Dials a peer QUIC endpoint and resolves once the authenticated handshake completes. */
  async dial(opts: QuicDialOptions): Promise<QuicConnectedInfo> {
    this.requireReady('dial');
    const { addr, peerSpkiSha256, token, timeoutMs } = opts;
    const frame = encodeQuicCommand({ op: 'dial', addr, peerSpkiSha256, token, timeoutMs });
    const request = Promise.withResolvers<QuicConnectedInfo>();
    this.transition({ kind: 'dialing', request }, timeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS);
    this.writeRaw(frame);
    return request.promise;
  }

  open(): Promise<QuicStream> {
    if (this.phase.kind === 'closed') return Promise.reject(this.phase.error ?? errQuicClosed());
    if (this.phase.kind !== 'connected') {
      return Promise.reject(new QuicMuxError('not_connected', `cannot open stream in state ${this.phase.kind}`));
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
    if (this.phase.kind === 'closed') return Promise.reject(this.phase.error ?? errQuicClosed());
    const s = this.acceptQueue.shift();
    if (s) return Promise.resolve(s);
    return new Promise<QuicStream>((resolve, reject) => {
      this.acceptWaiters.push({ resolve, reject });
    });
  }

  sendDatagram(data: Uint8Array): boolean {
    if (this.phase.kind !== 'connected' || !this.datagramsEnabled || data.byteLength > this.maxBodyBytes) return false;
    return this.writeRaw(encodeQuicFrame({ type: QuicFrameType.Datagram, streamId: 0, body: data }));
  }

  onDatagram(fn: (data: Uint8Array) => void): () => void {
    if (!this.closed) this.datagramListeners.add(fn);
    return () => {
      this.datagramListeners.delete(fn);
    };
  }

  onClose(fn: (err?: Error) => void): void {
    if (this.phase.kind === 'closed') fn(this.phase.error);
    else this.closeListeners.push(fn);
  }

  close(): void {
    this.shutdown(undefined, 'shutdown');
  }

  /** @internal */
  async sendStreamData(stream: QuicStream, data: Uint8Array): Promise<void> {
    for (;;) {
      if (this.phase.kind === 'closed') throw this.phase.error ?? errQuicClosed();
      if (this.streams.get(stream.id) !== stream) throw errQuicReset();
      const waiters = this.blocked;
      if (!waiters) break;
      await new Promise<void>((resolve, reject) => waiters.set(stream, { resolve, reject }));
    }
    if (!this.writeRaw(encodeQuicFrame({ type: QuicFrameType.StreamData, streamId: stream.id, body: data }))) throw errQuicClosed();
  }

  /** @internal */
  sendControlFrame(type: typeof QuicFrameType.StreamFin | typeof QuicFrameType.StreamReset, streamId: number): void {
    if (!this.closed) this.writeRaw(encodeQuicFrame({ type, streamId, body: EMPTY_BODY }));
  }

  /** @internal */
  sendStreamCredit(streamId: number, grantBytes: number): void {
    if (!this.closed && grantBytes > 0) this.writeRaw(encodeQuicStreamCredit(streamId, grantBytes));
  }

  /** @internal */
  forgetStream(stream: QuicStream): void {
    if (this.streams.get(stream.id) !== stream) return;
    this.streams.delete(stream.id);
    const waiter = this.blocked?.get(stream);
    this.blocked?.delete(stream);
    waiter?.reject(errQuicReset());
  }

  // A false return from Writable.write accepts the frame but blocks later
  // data writes. A broken pipe must instead fail the session and its waiters.
  private writeRaw(buf: Buffer): boolean {
    try {
      const stdin = this.proc?.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) throw new QuicMuxError('stdin_error', 'quic helper stdin closed');
      if (!stdin.write(buf) && !this.closed) this.blocked ??= new Map();
      return true;
    } catch (e) {
      this.shutdown(e instanceof Error ? e : new QuicMuxError('stdin_error', String(e)));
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
    const wakeWriters = () => {
      const waiters = this.blocked;
      this.blocked = undefined;
      if (waiters) for (const entry of waiters.values()) entry.resolve();
    };
    proc.stdin.on('drain', wakeWriters);
    // A broken pipe can close without another drain. Let pending writes
    // recheck both their stream and the pipe before touching it.
    proc.stdin.once('close', wakeWriters);
    proc.stdin.on('error', (err) => this.shutdown(err));

    proc.stdout.on('data', (chunk: Buffer | Uint8Array) => {
      if (this.closed) return;
      try {
        this.decoder.push(chunk, (frame) => this.handleFrame(frame));
      } catch (e) {
        this.shutdown(e instanceof Error ? e : new QuicMuxError('protocol_error', String(e)));
      }
    });
    for (const [event, why] of [
      ['end', 'ended'],
      ['close', 'closed'],
    ] as const) {
      proc.stdout.once(event, () => this.shutdown(new QuicMuxError('helper_exited', `quic helper stdout ${why}`), 'wait'));
    }
    proc.stdout.on('error', (err) => this.shutdown(err));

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
      this.proc = undefined;
      clearTimeout(this.killTimer);
      this.shutdown(err, 'wait');
    });
    proc.on?.('exit', (code, sig) => {
      this.proc = undefined;
      clearTimeout(this.killTimer);
      if (this.closed) return;
      // Allow final buffered error or closed events to arrive before reporting exit.
      const why = sig ? `signal ${sig}` : `code ${code ?? 'unknown'}`;
      this.exitTimer = setTimeout(() => {
        this.shutdown(new QuicMuxError('helper_exited', `quic helper exited (${why})`), 'wait');
      }, EXIT_DRAIN_GRACE_MS);
      this.exitTimer.unref?.();
    });
  }

  private handleFrame(frame: QuicStdioFrame): void {
    if (this.closed) return;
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

    const phase = this.phase;
    switch (ev.event) {
      case 'ready': {
        if (ev.version !== QUIC_PROTOCOL_VERSION || typeof ev.spkiSha256 !== 'string' || ev.spkiSha256.length === 0) {
          throw new QuicFramingError('invalid_ready', `invalid quic ready event (version=${String(ev.version)})`);
        }
        if (phase.kind !== 'init' && phase.kind !== 'starting') return;
        this._localSpkiSha256 = ev.spkiSha256;
        this.transition({ kind: 'ready' });
        if (phase.kind === 'starting') phase.request.resolve({ version: ev.version, spkiSha256: ev.spkiSha256 });
        break;
      }

      case 'listening': {
        if (phase.kind !== 'binding') return;
        if (ev.spkiSha256) this._localSpkiSha256 = ev.spkiSha256;
        const request = Promise.withResolvers<QuicConnectedInfo>();
        // A second frame can close the session before the caller sees the port.
        request.promise.catch(() => {});
        this.transition({ kind: 'listening', request }, phase.acceptTimeoutMs);
        phase.request.resolve({ port: ev.port, addr: ev.addr, spkiSha256: ev.spkiSha256, connected: request.promise });
        break;
      }

      case 'connected': {
        if (phase.kind !== 'listening' && phase.kind !== 'dialing') return;
        this.remote = { remoteAddr: ev.remoteAddr, datagrams: Boolean(ev.datagrams) };
        this.transition({ kind: 'connected' });
        phase.request.resolve({ ...this.remote });
        break;
      }

      case 'streamOpened': {
        if (this.streams.has(ev.streamId)) {
          throw new QuicFramingError('duplicate_stream', `duplicate streamId ${ev.streamId}`);
        }
        if (ev.initiator === 'local') {
          const pending = this.takeOpen(ev.reqId);
          if (!pending) {
            // A timed-out open no longer owns a stream.
            this.sendControlFrame(QuicFrameType.StreamReset, ev.streamId);
            return;
          }
          pending.resolve(this.registerStream(ev.streamId));
        } else if (ev.initiator === 'remote') {
          const waiter = this.acceptWaiters.shift();
          if (waiter) waiter.resolve(this.registerStream(ev.streamId));
          else if (this.acceptQueue.length < this.acceptBacklog) this.acceptQueue.push(this.registerStream(ev.streamId));
          else this.sendControlFrame(QuicFrameType.StreamReset, ev.streamId);
        }
        break;
      }

      case 'error': {
        const err = new QuicMuxError(ev.code || 'helper_error', ev.message || 'quic helper error');
        const pending = this.takeOpen(ev.reqId);
        if (pending) pending.reject(err);
        else if (phase.kind === 'init' || 'request' in phase) this.shutdown(err);
        else this.opts.onError?.(err);
        break;
      }

      case 'closed':
        this.shutdown(errQuicClosed(ev.reason), 'wait');
        break;
    }
  }

  private takeOpen(reqId: number | undefined): PendingOpen | undefined {
    if (reqId === undefined) return;
    const entry = this.pendingOpens.get(reqId);
    if (entry) {
      this.pendingOpens.delete(reqId);
      clearTimeout(entry.timer);
    }
    return entry;
  }

  private registerStream(id: number): QuicStream {
    const stream = new QuicStream(this, id);
    this.streams.set(id, stream);
    return stream;
  }

  private killChild(): void {
    try {
      this.proc?.kill('SIGTERM');
    } catch {
      // The helper may already have exited.
    }
  }

  private shutdown(error?: Error, mode: 'shutdown' | 'kill' | 'wait' = 'kill'): void {
    const phase = this.phase;
    if (phase.kind === 'closed') return;
    this.transition({ kind: 'closed', error });
    clearTimeout(this.exitTimer);

    if (mode === 'shutdown' && this.proc) {
      this.writeRaw(encodeQuicCommand({ op: 'shutdown' }));
      try {
        this.proc?.stdin.end();
      } catch {
        // The helper may already have closed stdin.
      }
    }
    if (this.proc) {
      if (mode === 'kill' || this.shutdownGraceMs <= 0) this.killChild();
      else {
        this.killTimer = setTimeout(() => this.killChild(), this.shutdownGraceMs);
        this.killTimer.unref?.();
      }
    }

    const reason = error ?? errQuicClosed();
    if ('request' in phase) phase.request.reject(reason);
    for (const item of this.pendingOpens.values()) {
      clearTimeout(item.timer);
      item.reject(reason);
    }
    this.pendingOpens.clear();
    for (const w of this.acceptWaiters.splice(0)) w.reject(reason);
    if (this.blocked) {
      for (const w of this.blocked.values()) w.reject(reason);
      this.blocked = undefined;
    }

    this.acceptQueue.length = 0;
    for (const stream of this.streams.values()) stream.destroy();
    this.streams.clear();
    this.datagramListeners.clear();
    for (const fn of this.closeListeners.splice(0)) fn(error);
  }
}
