// @state quic-session | Hub or node in-process QUIC session and stream ID | handshake, FIN, reset or close | negotiate a fresh transport over SSH | retire both directions and pending writes | Native Rust QUIC addon
// In-process QUIC StreamMux backed directly by Rust `net-quic` (`quinn` +
// `rustls`) through the core N-API addon (`native.node`) — zero subprocesses,
// zero stdio framing.
//
// Node APIs only: runs under both Bun and Electron (Node).
import { Duplex } from 'node:stream';
import {
  getLoadedNativeAddonSync,
  loadNativeAddon,
  type NativeAddon,
  type NativeQuicListenHandle,
  type NativeQuicPeer,
  type NativeQuicSession,
  type NativeQuicStream,
} from '#shared/native/index.ts';
import type { MuxStream, NativeSpliceHandoff, StreamMux } from './mux.ts';

export const QUIC_PROTOCOL_VERSION = 1;
export const QUIC_MAX_WRITE_CHUNK = 64 * 1024; // 64 KiB

const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_ACCEPT_BACKLOG = 512;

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

const CODED_ERR_RE = /^\[([A-Za-z0-9_]+)\]\s*(.*)$/s;

function toQuicError(err: unknown, fallbackCode = 'quic_error'): QuicMuxError {
  if (err instanceof QuicMuxError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const match = CODED_ERR_RE.exec(raw);
  if (match) return new QuicMuxError(match[1]!, match[2] || raw);
  return new QuicMuxError(fallbackCode, raw);
}

export interface QuicMuxOptions {
  /** Pre-loaded native addon instance (tests / callers that already loaded it). */
  readonly addon?: NativeAddon;
  /** Explicit path to the native addon `.node` binary. */
  readonly addonPath?: string;
  /** Host-private directory for SHA-256 verified embedded extraction (compiled binaries). */
  readonly hostDir?: string;
  /** Hub/node instance name used to derive `hostDir` when extracting embedded addons. */
  readonly instance?: string;
  /** Maximum wait for `open()` stream creation in ms (default 15_000; 0 disables). */
  readonly openTimeoutMs?: number;
  /** Maximum unaccepted remote streams buffered before resetting new ones (default 512). */
  readonly acceptBacklog?: number;
  /** Optional callback for non-fatal session-level errors. */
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
}

export interface QuicConnectedInfo {
  readonly remoteAddr: string;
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
  readonly timeoutMs?: number;
}

interface Deferred<T> {
  resolve(value: T): void;
  reject(err: Error): void;
}

type Phase =
  | { kind: 'init' | 'ready' | 'connected' }
  | { kind: 'starting'; request: Promise<QuicReadyInfo> }
  | { kind: 'listening'; handle: NativeQuicListenHandle }
  | { kind: 'dialing' }
  | { kind: 'closed'; error?: Error };

type StreamState = 'open' | 'sent-fin' | 'received-fin' | 'finished' | 'reset' | 'spliced';

/** Duplex stream adapter over one in-process Rust `NativeQuicStream`. */
export class QuicStream extends Duplex implements MuxStream {
  readonly id: number;
  private readonly mux: QuicMux;
  private readonly native: NativeQuicStream;
  private state: StreamState = 'open';
  private reading = false;
  private pulling = false;
  private inFlightRead?: Promise<void>;
  private readonly splicePrefix: Buffer[] = [];

  constructor(mux: QuicMux, native: NativeQuicStream) {
    super({ allowHalfOpen: true, readableHighWaterMark: QUIC_MAX_WRITE_CHUNK });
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
          chunk = await this.native.read(QUIC_MAX_WRITE_CHUNK);
        } catch (err) {
          if (this.state === 'spliced') return;
          this.handleRemoteReset(toQuicError(err, 'ECONNRESET'));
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

  private handleRemoteReset(err: QuicMuxError): void {
    if (this.state === 'reset' || this.state === 'spliced' || this.destroyed) return;
    this.state = 'reset';
    this.mux.forgetStream(this);
    const outErr = err.code === 'ECONNRESET' ? errQuicReset() : err;
    if (this.listenerCount('error')) this.destroy(outErr);
    else {
      queueMicrotask(() => {
        if (!this.destroyed) this.destroy(this.listenerCount('error') ? outErr : undefined);
      });
    }
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (this.state === 'spliced') return cb(errQuicStreamClosed());
    if (this.state === 'reset') return cb(errQuicReset());
    if (this.mux.closed) return cb(errQuicClosed());
    if (!this.canSend) return cb(errQuicStreamClosed());
    void this.native.write(chunk).then(
      () => cb(),
      (err) => {
        const mapped = toQuicError(err, 'ESTREAMCLOSED');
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
      // Ownership of the underlying native QUIC stream already moved to net-splice.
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

  /** Transfers ownership of the underlying `NativeQuicStream` to `net-splice`,
   * preserving every already-buffered byte in exact order with zero loss. */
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

export class QuicMux implements StreamMux {
  readonly kind = 'quic' as const;

  private readonly opts: QuicMuxOptions;
  private readonly openTimeoutMs: number;
  private readonly acceptBacklog: number;

  private peer?: NativeQuicPeer;
  private session?: NativeQuicSession;
  private phase: Phase = { kind: 'init' };
  private _localSpkiSha256 = '';
  private remote?: QuicConnectedInfo;

  private readonly streams = new Map<number, QuicStream>();
  private readonly acceptQueue: QuicStream[] = [];
  private readonly acceptWaiters: Array<Deferred<QuicStream>> = [];
  private readonly closeListeners: Array<(err?: Error) => void> = [];

  constructor(opts: QuicMuxOptions = {}) {
    this.opts = opts;
    this.openTimeoutMs = opts.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.acceptBacklog = opts.acceptBacklog ?? DEFAULT_ACCEPT_BACKLOG;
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

  get numStreams(): number {
    return this.streams.size;
  }

  /** Loads the native addon (if needed) and generates the ephemeral Ed25519
   * QUIC identity for this session. */
  start(): Promise<QuicReadyInfo> {
    const phase = this.phase;
    if (phase.kind === 'closed') return Promise.reject(phase.error ?? errQuicClosed());
    if (phase.kind === 'starting') return phase.request;
    if (phase.kind !== 'init') {
      return Promise.resolve({ version: QUIC_PROTOCOL_VERSION, spkiSha256: this._localSpkiSha256 });
    }

    const deferred = Promise.withResolvers<QuicReadyInfo>();
    this.phase = { kind: 'starting', request: deferred.promise };
    void (async () => {
      try {
        const addon =
          this.opts.addon ??
          (!this.opts.addonPath && !this.opts.hostDir && !this.opts.instance ? getLoadedNativeAddonSync() : null) ??
          (await loadNativeAddon({
            addonPath: this.opts.addonPath,
            hostDir: this.opts.hostDir,
            instance: this.opts.instance,
          }));
        if (this.phase.kind === 'closed') throw this.phase.error ?? errQuicClosed();
        const peer = new addon.NativeQuicPeer();
        this.peer = peer;
        this._localSpkiSha256 = peer.spkiSha256;
        this.phase = { kind: 'ready' };
        deferred.resolve({ version: QUIC_PROTOCOL_VERSION, spkiSha256: this._localSpkiSha256 });
      } catch (err) {
        const mapped = toQuicError(err, 'start_failed');
        this.shutdown(mapped);
        deferred.reject(mapped);
      }
    })();

    return deferred.promise;
  }

  private requireReady(operation: string): NativeQuicPeer {
    if (this.phase.kind === 'closed') throw this.phase.error ?? errQuicClosed();
    if (this.phase.kind !== 'ready' || !this.peer) {
      throw new QuicMuxError('invalid_state', `cannot ${operation} in state ${this.phase.kind}`);
    }
    return this.peer;
  }

  /** Binds an ephemeral UDP port in Rust and waits for one authenticated peer. */
  async listen(opts: QuicListenOptions): Promise<QuicListenResult> {
    const peer = this.requireReady('listen');
    let handle: NativeQuicListenHandle;
    try {
      handle = await peer.listen({
        bind: opts.bind,
        peerSpkiSha256: opts.peerSpkiSha256,
        token: opts.token,
        acceptTimeoutMs: opts.acceptTimeoutMs,
      });
    } catch (err) {
      const mapped = toQuicError(err, 'bind_failed');
      this.shutdown(mapped);
      throw mapped;
    }

    if (this.phase.kind === 'closed') {
      handle.close();
      throw this.phase.error ?? errQuicClosed();
    }

    this._localSpkiSha256 = handle.spkiSha256;
    this.phase = { kind: 'listening', handle };

    const connected = handle
      .accept()
      .then((session) => {
        if (this.phase.kind === 'closed') {
          session.close('closed');
          throw this.phase.error ?? errQuicClosed();
        }
        this.attachSession(session);
        return { remoteAddr: session.remoteAddr };
      })
      .catch((err) => {
        const mapped = toQuicError(err, 'accept_failed');
        this.shutdown(mapped);
        throw mapped;
      });
    // Prevent unhandled rejection when caller tears down before awaiting connected.
    connected.catch(() => {});

    return {
      port: handle.port,
      addr: handle.addr,
      spkiSha256: handle.spkiSha256,
      connected,
    };
  }

  /** Dials a peer QUIC endpoint and resolves once the mutually-pinned handshake completes. */
  async dial(opts: QuicDialOptions): Promise<QuicConnectedInfo> {
    const peer = this.requireReady('dial');
    this.phase = { kind: 'dialing' };
    try {
      const session = await peer.dial({
        addr: opts.addr,
        peerSpkiSha256: opts.peerSpkiSha256,
        token: opts.token,
        timeoutMs: opts.timeoutMs,
      });
      const afterDial = this.currentPhase();
      if (afterDial.kind === 'closed') {
        session.close('closed');
        throw afterDial.error ?? errQuicClosed();
      }
      this.attachSession(session);
      return { remoteAddr: session.remoteAddr };
    } catch (err) {
      const mapped = toQuicError(err, 'dial_failed');
      this.shutdown(mapped);
      throw mapped;
    }
  }

  private attachSession(session: NativeQuicSession): void {
    this.session = session;
    this.remote = { remoteAddr: session.remoteAddr };
    this.phase = { kind: 'connected' };

    void session.waitClosed().then(
      (reason) => this.shutdown(errQuicClosed(reason || 'closed')),
      (err) => this.shutdown(toQuicError(err, 'ESESSIONSHUTDOWN')),
    );

    void this.acceptLoop(session);
  }

  private currentPhase(): Phase {
    return this.phase;
  }

  private async acceptLoop(session: NativeQuicSession): Promise<void> {
    for (;;) {
      if (this.currentPhase().kind === 'closed') return;
      let nativeStream: NativeQuicStream;
      try {
        nativeStream = await session.acceptStream();
      } catch (err) {
        if (this.currentPhase().kind !== 'closed') {
          this.shutdown(toQuicError(err, 'ESESSIONSHUTDOWN'));
        }
        return;
      }

      if (this.currentPhase().kind === 'closed') {
        nativeStream.reset();
        return;
      }

      const waiter = this.acceptWaiters.shift();
      if (waiter) {
        const stream = this.trackStream(nativeStream);
        waiter.resolve(stream);
      } else if (this.acceptQueue.length < this.acceptBacklog) {
        const stream = this.trackStream(nativeStream);
        this.acceptQueue.push(stream);
      } else {
        nativeStream.reset();
      }
    }
  }

  private trackStream(nativeStream: NativeQuicStream): QuicStream {
    const stream = new QuicStream(this, nativeStream);
    this.streams.set(stream.id, stream);
    return stream;
  }

  async open(): Promise<QuicStream> {
    if (this.phase.kind === 'closed') throw this.phase.error ?? errQuicClosed();
    if (this.phase.kind !== 'connected' || !this.session) {
      throw new QuicMuxError('not_connected', `cannot open stream in state ${this.phase.kind}`);
    }

    const session = this.session;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const opening = session.openStream();

    try {
      const nativeStream =
        this.openTimeoutMs > 0
          ? await Promise.race([
              opening,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  reject(new QuicMuxError('timeout', 'quic openStream timed out'));
                }, this.openTimeoutMs);
                timer.unref?.();
              }),
            ])
          : await opening;
      const afterOpen = this.currentPhase();
      if (afterOpen.kind === 'closed') {
        nativeStream.reset();
        throw afterOpen.error ?? errQuicClosed();
      }
      return this.trackStream(nativeStream);
    } catch (err) {
      if (timedOut) {
        // Reset late stream if it finishes after local timeout.
        void opening.then(
          (late) => late.reset(),
          () => {},
        );
      }
      throw toQuicError(err, 'open_failed');
    } finally {
      clearTimeout(timer);
    }
  }

  accept(): Promise<QuicStream> {
    if (this.phase.kind === 'closed') return Promise.reject(this.phase.error ?? errQuicClosed());
    const queued = this.acceptQueue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<QuicStream>((resolve, reject) => {
      this.acceptWaiters.push({ resolve, reject });
    });
  }

  onClose(fn: (err?: Error) => void): void {
    if (this.phase.kind === 'closed') fn(this.phase.error);
    else this.closeListeners.push(fn);
  }

  close(): void {
    this.shutdown(undefined);
  }

  /** @internal */
  forgetStream(stream: QuicStream): void {
    if (this.streams.get(stream.id) === stream) {
      this.streams.delete(stream.id);
    }
  }

  private shutdown(err?: Error): void {
    const prev = this.phase;
    if (prev.kind === 'closed') return;
    this.phase = { kind: 'closed', error: err };

    if (prev.kind === 'listening') {
      prev.handle.close();
    }
    this.session?.close(err ? err.message : 'shutdown');
    this.session = undefined;
    this.peer = undefined;

    const closeErr = err ?? errQuicClosed();
    while (this.acceptWaiters.length > 0) {
      this.acceptWaiters.shift()!.reject(closeErr);
    }
    const queued = new Set(this.acceptQueue.splice(0));
    for (const s of [...this.streams.values()]) {
      this.streams.delete(s.id);
      if (queued.has(s) || s.destroyed) {
        if (!s.destroyed) s.destroy();
      } else {
        s.destroy(s.listenerCount('error') ? closeErr : undefined);
      }
    }

    const listeners = this.closeListeners.splice(0);
    for (const fn of listeners) fn(err);
  }
}
