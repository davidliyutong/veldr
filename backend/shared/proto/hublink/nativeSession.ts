// Adapts an in-process Rust `NativeHublinkSession` + `NativeHublinkStream`
// (`net-hublink` via `native.node`) onto the exact `HublinkSession`, `MuxLike`,
// and `MuxStream` interfaces used by Hub and Electron Main.
//
// NOT imported by Mobile PWA (which uses pure-TS `mux.ts` / `noiseCore.ts`).
import {
  getLoadedNativeAddonSync,
  type NativeAddon,
  type NativeLink,
  type NativeHublinkByteStreamBridge,
  type NativeHublinkMessageBridge,
  type NativeHublinkServerAcceptor,
  type NativeHublinkSession,
  type NativeHublinkStream,
  type NativeMuxOptions,
  type NativeStreamEvent,
} from '../../native/index';
import { CancelCode, type CancelCodeValue, type StreamKind } from './frame';
import { detachRawByteStream, type DetachedByteStream } from './framing';
import { HublinkHandshakeError, type HandshakeErrorCode, type Hello, type SessionMode } from './hello';
import type { MuxLike, MuxStats, MuxStream, OpenStreamOptions, StreamSendOptions } from './mux';
import type {
  ClientSessionOptions,
  DeviceLookupResult,
  HublinkSession,
  LookupDevice,
  ServerSessionOptions,
  SessionMuxOptions,
} from './session';
import type { LaneClass, Transport } from './transport';

const EMPTY_U8 = new Uint8Array(0);
/** Events one stream delivers before other work of the event loop has a turn. */
const RECV_BURST = 256;
const HANDSHAKE_ERR_RE = /^\[hublink_handshake:(\{.*?\})\]\s*(.*)$/s;

/** Reconstructs a `HublinkHandshakeError` from a coded Rust N-API error when
 * applicable, returning `null` for non-handshake errors. */
export function parseNativeHandshakeError(err: unknown): HublinkHandshakeError | null {
  if (err instanceof HublinkHandshakeError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const match = HANDSHAKE_ERR_RE.exec(raw);
  if (!match) return null;
  try {
    const meta = JSON.parse(match[1]!) as {
      code?: string;
      transportLost?: boolean;
      peer?: { proto?: Hello['proto']; api?: Hello['api']; build?: string };
    };
    const code = (meta.code || 'handshake_failed') as HandshakeErrorCode;
    return new HublinkHandshakeError(code, match[2] || raw, meta.peer, meta.transportLost === true);
  } catch {
    return new HublinkHandshakeError('handshake_failed', raw);
  }
}

/** Converts TS `SessionMuxOptions` into Rust `NativeMuxOptions`. */
export function toNativeMuxOptions(opts?: SessionMuxOptions): NativeMuxOptions | undefined {
  if (!opts) return undefined;
  return {
    ...(opts.maxMessageBytes !== undefined ? { maxMessageBytes: opts.maxMessageBytes } : {}),
    ...(opts.initialStreamWindow !== undefined ? { initialStreamWindow: opts.initialStreamWindow } : {}),
    ...(opts.bulkStreamWindow !== undefined ? { bulkStreamWindow: opts.bulkStreamWindow } : {}),
    ...(opts.maxStreamRecvBytes !== undefined ? { maxStreamRecvBytes: opts.maxStreamRecvBytes } : {}),
    ...(opts.maxSessionRecvBytes !== undefined ? { maxSessionRecvBytes: opts.maxSessionRecvBytes } : {}),
    ...(opts.maxSessionReassemblyBytes !== undefined ? { maxSessionReassemblyBytes: opts.maxSessionReassemblyBytes } : {}),
    ...(opts.maxConcurrentStreams !== undefined ? { maxConcurrentStreams: opts.maxConcurrentStreams } : {}),
    ...(opts.singlePipeBulkBurst !== undefined ? { singlePipeBulkBurst: opts.singlePipeBulkBurst } : {}),
  };
}

export interface NativeMuxCallbacks {
  readonly onStream?: (stream: MuxStream) => void;
  readonly onSessionMessage?: (msg: Uint8Array) => void;
  readonly onClose?: (reason: string) => void;
}

type TerminalPhase =
  | { readonly kind: 'receiving' }
  // The local direction may still be open, so a cancellation can follow.
  | { readonly kind: 'ended' }
  | { readonly kind: 'cancelled'; readonly code: CancelCodeValue; readonly reason: string };

/** Delivers a native stream's events to its handlers with the semantics of
 * `mux.ts`: a cancellation that follows the remote FIN is reported, and a handler
 * that throws cancels its own stream only. The native side reports no
 * cancellation once both directions have ended. */
export class NativeStreamEvents {
  private readonly stream: Pick<MuxStream, 'closed' | 'cancel'>;
  private phase: TerminalPhase = { kind: 'receiving' };
  private messageHandler?: (msg: Uint8Array, aux: number) => void;
  private readonly endListeners: Array<() => void> = [];
  private readonly cancelListeners: Array<(code: CancelCodeValue, reason: string) => void> = [];

  constructor(stream: Pick<MuxStream, 'closed' | 'cancel'>) {
    this.stream = stream;
  }

  get cancelled(): boolean {
    return this.phase.kind === 'cancelled';
  }

  onMessage(fn: (msg: Uint8Array, aux: number) => void): void {
    this.messageHandler = fn;
  }

  onEnd(fn: () => void): void {
    if (this.phase.kind === 'receiving') this.endListeners.push(fn);
    else if (this.phase.kind === 'ended') fn();
  }

  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void {
    if (this.phase.kind === 'cancelled') fn(this.phase.code, this.phase.reason);
    else this.cancelListeners.push(fn);
  }

  deliver(ev: NativeStreamEvent): void {
    if (this.phase.kind === 'cancelled') return;
    if (ev.kind === 'message') {
      this.run(() => this.messageHandler?.(ev.data ?? EMPTY_U8, ev.aux ?? 0));
    } else if (ev.kind === 'end') {
      if (this.phase.kind === 'ended') return;
      this.phase = { kind: 'ended' };
      for (const fn of this.endListeners.splice(0)) this.run(fn);
    } else if (ev.kind === 'cancelled') {
      const code = (ev.code ?? CancelCode.CANCELLED) as CancelCodeValue;
      const reason = ev.reason ?? '';
      this.phase = { kind: 'cancelled', code, reason };
      this.endListeners.length = 0;
      for (const fn of this.cancelListeners.splice(0)) this.run(() => fn(code, reason));
    }
  }

  private run(fn: () => void): void {
    try {
      fn();
    } catch {
      cancelFailedStream(this.stream);
    }
  }
}

function cancelFailedStream(stream: Pick<MuxStream, 'closed' | 'cancel'>): void {
  if (!stream.closed) stream.cancel(CancelCode.CANCELLED, 'stream handler error');
}

/** Hands an incoming stream to `onStream`; a handler that fails, synchronously or
 * later, cancels that stream only. */
export function acceptNativeStream(stream: MuxStream, onStream: ((stream: MuxStream) => unknown) | undefined): void {
  if (!onStream) {
    stream.cancel(CancelCode.REFUSED, 'incoming streams not accepted');
    return;
  }
  try {
    Promise.resolve(onStream(stream)).catch(() => cancelFailedStream(stream));
  } catch {
    cancelFailedStream(stream);
  }
}

/** Adapts one in-process Rust `NativeHublinkStream` to `MuxStream`, preserving
 * lazy `onMessage()` attachment, unattached terminal delivery (`onEnd`/
 * `onCancel`), `pause(bypass)` control-frame bypass, and zero-copy handoff via
 * `takeNativeSpliceHandle()`. */
export class NativeHublinkStreamAdapter implements MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly openPayload: Uint8Array;

  private readonly native: NativeHublinkStream;
  private readonly events = new NativeStreamEvents(this);
  private attached = false;
  private spliced = false;
  private readonly idleTask: Promise<void>;

  constructor(native: NativeHublinkStream) {
    this.native = native;
    this.id = native.id;
    this.kind = native.kind as StreamKind;
    this.sendLane = native.sendLane as LaneClass;
    this.recvLane = native.recvLane as LaneClass;
    this.openPayload = native.openPayload;
    // Waiting tells the native side that nobody reads yet, so whoever receives
    // this stream first gets its synchronous turn to attach.
    this.idleTask = Promise.resolve().then(() => this.watchIdleTerminal());
  }

  get closed(): boolean {
    return this.native.isClosed;
  }

  get recvBufferedBytes(): number {
    return this.native.recvBufferedBytes;
  }

  send(msg: Uint8Array, opts?: StreamSendOptions): Promise<void> {
    return this.native.send(msg, opts?.fin, opts?.aux);
  }

  trySend(msg: Uint8Array, opts?: StreamSendOptions): boolean {
    return this.native.trySend(msg, opts?.fin, opts?.aux);
  }

  end(): void {
    this.native.end();
  }

  cancel(code?: CancelCodeValue, reason?: string): void {
    this.native.cancel(code, reason);
  }

  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void {
    this.native.pause(Boolean(bypass));
  }

  resume(): void {
    this.native.resume();
  }

  onMessage(fn: (msg: Uint8Array, aux: number) => void): void {
    if (this.spliced) return;
    this.events.onMessage(fn);
    if (!this.attached) {
      this.attached = true;
      this.native.attach();
      void this.recvLoop();
    }
  }

  onEnd(fn: () => void): void {
    this.events.onEnd(fn);
  }

  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void {
    this.events.onCancel(fn);
  }

  async takeClientEndpoint() {
    if (!(await this.takeNativeSpliceHandle())) throw Error('stream unavailable');
    return this.native;
  }

  /** Transfers ownership of this unattached stream directly to Rust `net-splice`
   * without popping any message from the Rust receive queue. Half-open remote
   * `FIN` is still spliceable because `MuxStreamIo::poll_read`
   * yields clean EOF while the local write direction remains open. */
  async takeNativeSpliceHandle(): Promise<number | null> {
    if (this.attached || this.spliced || this.closed || this.events.cancelled) return null;
    const handle = this.native.spliceHandle;
    if (!handle) return null;
    this.spliced = true;
    this.native.prepareSplice();
    await this.idleTask;
    if (this.closed || this.events.cancelled) {
      this.native.cancel(CancelCode.CANCELLED, 'aborted');
      return null;
    }
    return handle;
  }

  private async watchIdleTerminal(): Promise<void> {
    // An event already taken from the native side is delivered even if
    // onMessage() attached (or a splice started) before this continuation ran.
    while (!this.attached && !this.spliced) {
      let ev: NativeStreamEvent | null;
      try {
        ev = await this.native.waitTerminalIfIdle();
      } catch {
        return;
      }
      if (!ev) return;
      this.events.deliver(ev);
    }
  }

  private async recvLoop(): Promise<void> {
    await this.idleTask;
    for (;;) {
      try {
        if (!(await this.native.waitReadable())) return;
      } catch {
        return;
      }
      for (let i = 0; i < RECV_BURST; i++) {
        const ev = this.native.tryRecv();
        if (!ev) break;
        this.events.deliver(ev);
      }
    }
  }
}

/** Adapts an in-process Rust `NativeHublinkSession` onto `MuxLike`. */
export class NativeHublinkMuxAdapter implements MuxLike {
  readonly singlePipe: boolean;
  private readonly native: NativeHublinkSession;
  private readonly callbacks: NativeMuxCallbacks;
  private _closed = false;
  private closeFired = false;

  constructor(native: NativeHublinkSession, callbacks: NativeMuxCallbacks = {}) {
    this.native = native;
    this.singlePipe = native.transportKind !== 'rtc';
    this.callbacks = callbacks;
    this._closed = native.isClosed;
    void this.pumpStreams();
    void this.pumpSessionMessages();
    void this.watchClose();
  }

  get closed(): boolean {
    return this._closed || this.native.isClosed;
  }

  get peerGoaway(): string | undefined {
    return this.native.peerGoaway ?? undefined;
  }

  stats(): MuxStats {
    return this.native.stats();
  }

  openStream(opts?: OpenStreamOptions): MuxStream {
    const ns = this.native.openStream(
      opts
        ? {
            kind: opts.kind,
            initLane: opts.lanes?.init,
            respLane: opts.lanes?.resp,
            payload: opts.payload,
            fin: opts.fin,
          }
        : undefined,
    );
    return new NativeHublinkStreamAdapter(ns);
  }

  sendSessionMessage(data: Uint8Array): void {
    this.native.sendSessionMessage(data);
  }

  ping(payload?: Uint8Array, timeoutMs?: number): Promise<number> {
    return this.native.ping(payload, timeoutMs);
  }

  goaway(code = 0, reason = '', graceMs = 0): void {
    this.native.goaway(code, reason, graceMs);
  }

  close(reason = 'closed'): void {
    this._closed = true;
    this.native.close(reason);
    this.fireClose(reason);
  }

  private fireClose(reason: string): void {
    if (this.closeFired) return;
    this.closeFired = true;
    this._closed = true;
    this.callbacks.onClose?.(reason);
  }

  private async pumpStreams(): Promise<void> {
    for (;;) {
      let ns: NativeHublinkStream | null;
      try {
        ns = await this.native.nextStream();
      } catch {
        return;
      }
      if (!ns) return;
      acceptNativeStream(new NativeHublinkStreamAdapter(ns), this.callbacks.onStream);
    }
  }

  private async pumpSessionMessages(): Promise<void> {
    for (;;) {
      let msg: Buffer | null;
      try {
        msg = await this.native.nextSessionMessage();
      } catch {
        return;
      }
      if (!msg) return;
      try {
        this.callbacks.onSessionMessage?.(msg);
      } catch {
        // One rejected message must not end the delivery of later ones.
      }
    }
  }

  private async watchClose(): Promise<void> {
    try {
      const reason = await this.native.waitClosed();
      this.fireClose(reason || 'closed');
    } catch {
      this.fireClose('closed');
    }
  }
}

/** Wraps an authenticated Rust `NativeHublinkSession` into the shared
 * `HublinkSession` contract. */
export function wrapNativeHublinkSession(native: NativeHublinkSession, callbacks: NativeMuxCallbacks = {}): HublinkSession {
  const mux = new NativeHublinkMuxAdapter(native, callbacks);
  return {
    role: native.role as 'initiator' | 'responder',
    transportKind: native.transportKind as Transport['kind'],
    encrypted: native.encrypted,
    mode: native.mode as SessionMode,
    proto: native.proto,
    api: native.api,
    caps: native.caps,
    peerBuild: native.peerBuild,
    ...(native.peerStaticPubKey ? { peerStaticPubKey: Uint8Array.from(native.peerStaticPubKey) } : {}),
    ...(native.deviceId ? { deviceId: native.deviceId } : {}),
    ...(native.handshakeHash ? { handshakeHash: native.handshakeHash } : {}),
    ...(native.verifyKey ? { verifyKey: native.verifyKey } : {}),
    mux,
    openStream: (o) => mux.openStream(o),
    ping: (p, t) => mux.ping(p, t),
    close: (r) => mux.close(r),
  };
}

// ---------------------------------------------------------------------------
// Wave 4D: Native Rust L0 Bridge Wiring (WSS, SSH, client.sock)
// ---------------------------------------------------------------------------

const BRIDGE_HIGH_WATER = 2 << 20;
const BRIDGE_LOW_WATER = 512 << 10;

export interface BridgeNativeAddon {
  hublinkCreateMessageBridge: NonNullable<NativeAddon['hublinkCreateMessageBridge']>;
  hublinkCreateByteStreamBridge: NonNullable<NativeAddon['hublinkCreateByteStreamBridge']>;
  hublinkOpenClientOnBridge: NonNullable<NativeAddon['hublinkOpenClientOnBridge']>;
  hublinkAcceptServerOnBridge: NonNullable<NativeAddon['hublinkAcceptServerOnBridge']>;
}

/** Returns a narrowed addon handle when Wave 4D bridge APIs are exported. */
export function asBridgeNativeAddon(addon: NativeAddon | null): BridgeNativeAddon | null {
  if (
    addon &&
    typeof addon.hublinkCreateMessageBridge === 'function' &&
    typeof addon.hublinkCreateByteStreamBridge === 'function' &&
    typeof addon.hublinkOpenClientOnBridge === 'function' &&
    typeof addon.hublinkAcceptServerOnBridge === 'function'
  ) {
    return addon as BridgeNativeAddon;
  }
  return null;
}

/** Loads (or retrieves the cached) native addon when Wave 4D bridge APIs are
 * exported; returns `null` if no native addon is staged. */
export function tryGetBridgeNativeAddon(): BridgeNativeAddon | null {
  return asBridgeNativeAddon(getLoadedNativeAddonSync());
}

interface WiredBridge {
  readonly bridge: NativeHublinkMessageBridge | NativeHublinkByteStreamBridge | NativeLink;
  /** Stops receiving further inbound data immediately (keeps EOF/close detection
   * when server is waiting on `rejectCloseDelayMs`). */
  stopInboundData(): void;
  /** Tears down all stream/transport listeners and closes the bridge & transport
   * immediately (used when client handshake fails and no reply needs flushing). */
  abortNow(reason: string): void;
}

function wireByteStreamBridge(addon: BridgeNativeAddon, detached: DetachedByteStream): WiredBridge {
  const { readable, writable } = detached;
  const bridge = addon.hublinkCreateByteStreamBridge({
    kind: detached.kind,
    maxMessage: detached.maxMessage,
    ...(detached.initialBytes.byteLength > 0 ? { initialBytes: detached.initialBytes } : {}),
    highWaterMark: BRIDGE_HIGH_WATER,
    lowWaterMark: BRIDGE_LOW_WATER,
  });

  let readPaused = false;
  let inboundEnded = false;
  let writeFailed = false;
  let listenersCleaned = false;
  let drainWaiter: (() => void) | null = null;

  const wakeDrain = () => {
    const w = drainWaiter;
    drainWaiter = null;
    w?.();
  };

  const onData = (chunk: Buffer | Uint8Array | string) => {
    if (inboundEnded) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (!bridge.pushWire(bytes) && !readPaused) {
      readPaused = true;
      readable.pause();
      void bridge.waitInboundWritable().then(() => {
        readPaused = false;
        if (!inboundEnded) readable.resume();
      });
    }
  };
  const onReadEnd = () => {
    if (inboundEnded) return;
    inboundEnded = true;
    bridge.endInbound();
  };
  const onReadClose = () => {
    if (inboundEnded) return;
    inboundEnded = true;
    bridge.close('closed');
  };
  const onReadError = (err: Error) => {
    if (inboundEnded) return;
    inboundEnded = true;
    bridge.close(err?.message || 'read error');
  };
  const onWritableDrain = () => wakeDrain();
  const onWritableClose = () => {
    writeFailed = true;
    wakeDrain();
    bridge.close('closed');
  };
  const onWritableError = (err: Error) => {
    writeFailed = true;
    wakeDrain();
    bridge.close(err?.message || 'write error');
  };

  const cleanupIo = () => {
    if (listenersCleaned) return;
    listenersCleaned = true;
    readable.off('data', onData);
    readable.off('end', onReadEnd);
    readable.off('close', onReadClose);
    readable.off('error', onReadError);
    writable.off('drain', onWritableDrain);
    writable.off('close', onWritableClose);
    writable.off('error', onWritableError);
  };

  readable.on('data', onData);
  readable.on('end', onReadEnd);
  readable.on('close', onReadClose);
  readable.on('error', onReadError);
  writable.on('drain', onWritableDrain);
  writable.on('close', onWritableClose);
  writable.on('error', onWritableError);

  detached.onClose((reason) => {
    inboundEnded = true;
    writeFailed = true;
    wakeDrain();
    cleanupIo();
    bridge.close(reason);
  });

  if (readable.isPaused()) readable.resume();

  let bridgeClosed = false;
  void bridge.waitClosed().then(
    () => {
      bridgeClosed = true;
      wakeDrain();
    },
    () => {
      bridgeClosed = true;
      wakeDrain();
    },
  );

  // Outbound pump ALWAYS drains until `pullWire()` returns `null` so:
  //   1. Encrypted `HelloReject` / `GOAWAY` frames flush cleanly (`rejectCloseDelayMs`), and
  //   2. Rust's `ChannelIo` writer task can never block on a full outbound queue on EPIPE.
  // If the peer is stalled on `drainWaiter` when Rust closes (e.g. device revocation),
  // `waitClosed()` wakes `drainWaiter` immediately and closes the socket.
  void (async () => {
    try {
      for (;;) {
        const wire = await bridge.pullWire();
        if (!wire) break;
        if (writeFailed) continue;
        let ok: boolean;
        try {
          ok = writable.write(wire);
        } catch (err) {
          writeFailed = true;
          bridge.close(err instanceof Error ? err.message : String(err));
          continue;
        }
        if (!ok && !writeFailed) {
          if (bridgeClosed) break;
          await new Promise<void>((resolve) => {
            if (writeFailed || bridgeClosed) return resolve();
            drainWaiter = resolve;
          });
          if (bridgeClosed) break;
        }
      }
    } catch {
      // ignore teardown errors
    } finally {
      cleanupIo();
      detached.close(bridge.closeReason ?? 'closed');
    }
  })();

  return {
    bridge,
    stopInboundData() {
      readable.off('data', onData);
    },
    abortNow(reason: string) {
      inboundEnded = true;
      writeFailed = true;
      wakeDrain();
      cleanupIo();
      bridge.close(reason);
      detached.close(reason);
    },
  };
}

function wireMessageBridge(addon: BridgeNativeAddon, transport: Transport): WiredBridge {
  const bridge = addon.hublinkCreateMessageBridge({
    kind: transport.kind,
    maxMessage: transport.maxMessage,
    singlePipe: true,
    highWaterMark: BRIDGE_HIGH_WATER,
    lowWaterMark: BRIDGE_LOW_WATER,
  });

  const lane = transport.lanes.control;
  let transportClosed = false;
  let bridgeClosed = false;
  let ignoringInbound = false;
  let inboundPaused = false;
  let inboundWaitScheduled = false;
  let drainWaiter: (() => void) | null = null;

  const wakeDrain = () => {
    const w = drainWaiter;
    drainWaiter = null;
    w?.();
  };

  void bridge.waitClosed().then(
    () => {
      bridgeClosed = true;
      wakeDrain();
    },
    () => {
      bridgeClosed = true;
      wakeDrain();
    },
  );

  const pauseTransportInbound = () => {
    if (inboundPaused || transportClosed || ignoringInbound) return;
    inboundPaused = true;
    transport.pauseInbound?.();
    if (!inboundWaitScheduled) {
      inboundWaitScheduled = true;
      void bridge.waitInboundWritable().then(
        () => {
          inboundWaitScheduled = false;
          if (!inboundPaused) return;
          inboundPaused = false;
          if (!transportClosed && !ignoringInbound) {
            transport.resumeInbound?.();
          }
        },
        () => {
          inboundWaitScheduled = false;
          inboundPaused = false;
        },
      );
    }
  };

  lane.onDrain(wakeDrain);
  transport.onClose((reason) => {
    transportClosed = true;
    inboundPaused = false;
    wakeDrain();
    bridge.close(reason);
  });
  lane.onMessage((msg) => {
    if (transportClosed || ignoringInbound) return;
    if (!bridge.pushInbound(msg)) {
      pauseTransportInbound();
    }
  });

  // Outbound pump respects `lane.send() -> false` + `lane.onDrain()` (which
  // enforces `ws.bufferedAmount <= LWM` on WSS) and keeps draining until
  // `pullOutbound()` returns `null` so `HelloReject` / `GOAWAY` always flush.
  // If the peer stalls on `drainWaiter` while Rust closes (e.g. device revocation),
  // `waitClosed()` wakes `drainWaiter` immediately and closes `transport`.
  void (async () => {
    try {
      let abortedByClose = false;
      for (;;) {
        const batch = await bridge.pullOutbound();
        if (!batch) break;
        if (transportClosed) continue;
        for (const msg of batch) {
          if (transportClosed) break;
          let ok: boolean;
          try {
            ok = lane.send(msg);
          } catch (err) {
            transportClosed = true;
            bridge.close(err instanceof Error ? err.message : String(err));
            break;
          }
          if (!ok && !transportClosed) {
            if (bridgeClosed) {
              abortedByClose = true;
              break;
            }
            await new Promise<void>((resolve) => {
              if (transportClosed || bridgeClosed) return resolve();
              drainWaiter = resolve;
            });
            if (bridgeClosed) {
              abortedByClose = true;
              break;
            }
          }
        }
        if (abortedByClose) break;
      }
    } catch {
      // ignore teardown errors
    } finally {
      if (!transportClosed) {
        transport.close(bridge.closeReason ?? 'closed');
      }
    }
  })();

  return {
    bridge,
    stopInboundData() {
      ignoringInbound = true;
      lane.onMessage(() => {});
    },
    abortNow(reason: string) {
      ignoringInbound = true;
      transportClosed = true;
      wakeDrain();
      lane.onMessage(() => {});
      bridge.close(reason);
      transport.close(reason);
    },
  };
}

function wireBridgeForTransport(addon: BridgeNativeAddon, transport: Transport): WiredBridge {
  const link = (transport as Transport & { nativeLink?: NativeLink }).nativeLink;
  if (link)
    return {
      bridge: link,
      abortNow: (reason) => link.close(reason),
      // The native acceptor owns the reject and final close once attached.
      stopInboundData() {},
    };
  const detached = detachRawByteStream(transport);
  if (detached) return wireByteStreamBridge(addon, detached);
  return wireMessageBridge(addon, transport);
}

function toNativeHello(hello: Hello) {
  return {
    proto: { min: hello.proto.min, max: hello.proto.max },
    api: { min: hello.api.min, max: hello.api.max },
    caps: [...hello.caps],
    build: hello.build,
  };
}

/** Opens a client Noise IK + L1 Rust `NativeHublinkSession` over a single-pipe
 * L0 `Transport` (WSS, SSH, `client.sock`, or generic single-pipe transport). */
export async function openNativeClientSession(
  addon: BridgeNativeAddon,
  transport: Transport,
  opts: ClientSessionOptions,
): Promise<HublinkSession> {
  const wired = wireBridgeForTransport(addon, transport);
  try {
    const native = await addon.hublinkOpenClientOnBridge(wired.bridge, {
      hello: toNativeHello(opts.hello),
      staticPrivateKey: opts.staticKeyPair.privateKey,
      staticPublicKey: opts.staticKeyPair.publicKey,
      serverStaticPubKey: opts.serverStaticPubKey,
      ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
      mux: toNativeMuxOptions(opts.mux),
    });
    return wrapNativeHublinkSession(native, {
      onStream: opts.mux?.onStream,
      onSessionMessage: opts.mux?.onSessionMessage,
      onClose: opts.mux?.onClose,
    });
  } catch (err) {
    const hs = parseNativeHandshakeError(err);
    wired.abortNow(hs?.code ?? 'handshake_failed');
    if (hs) throw hs;
    throw err;
  }
}

async function pumpAcceptorDeviceLookup(
  acceptor: NativeHublinkServerAcceptor,
  lookupDevice: LookupDevice,
  onError: (err: unknown) => void,
): Promise<void> {
  let req;
  try {
    req = await acceptor.nextDeviceLookup();
  } catch {
    return;
  }
  if (!req) return;
  try {
    const res: DeviceLookupResult = await lookupDevice(Uint8Array.from(req.pubkey), req.hello);
    switch (res.status) {
      case 'ok':
        req.resolveOk(res.deviceId);
        break;
      case 'unknown':
        req.resolveUnknown(res.allowPairing === true);
        break;
      case 'revoked':
        req.resolveRevoked();
        break;
      case 'drop':
        req.resolveDrop(res.reason);
        break;
    }
  } catch (err) {
    onError(err);
    req.reject(err instanceof Error ? err.message : String(err));
  }
}

/** Accepts a server Noise IK + L1 Rust `NativeHublinkSession` over a single-pipe
 * L0 `Transport` (WSS, SSH, `client.sock`, or generic single-pipe transport). */
export async function acceptNativeServerSession(
  addon: BridgeNativeAddon,
  transport: Transport,
  opts: ServerSessionOptions,
): Promise<HublinkSession> {
  const wired = wireBridgeForTransport(addon, transport);
  let acceptorCreated = false;
  let hasLookupError = false;
  let lookupError: unknown;
  try {
    const acceptor = addon.hublinkAcceptServerOnBridge(wired.bridge, {
      hello: toNativeHello(opts.hello),
      staticPrivateKey: opts.staticKeyPair.privateKey,
      staticPublicKey: opts.staticKeyPair.publicKey,
      ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
      ...(opts.rejectCloseDelayMs !== undefined ? { rejectCloseDelayMs: opts.rejectCloseDelayMs } : {}),
      mux: toNativeMuxOptions(opts.mux),
    });
    acceptorCreated = true;
    void pumpAcceptorDeviceLookup(acceptor, opts.lookupDevice, (err) => {
      hasLookupError = true;
      lookupError = err;
    });
    const native = await acceptor.waitSession();
    return wrapNativeHublinkSession(native, {
      onStream: opts.mux?.onStream,
      onSessionMessage: opts.mux?.onSessionMessage,
      onClose: opts.mux?.onClose,
    });
  } catch (err) {
    if (!acceptorCreated) {
      // Synchronous throw before Rust took ownership of the transport: tear down
      // bridge, outbound pump, and underlying socket immediately.
      wired.abortNow('accept_failed');
    } else {
      // Stop reading further inbound data while letting the outbound pump flush
      // any encrypted HelloReject across `rejectCloseDelayMs` until Rust closes.
      wired.stopInboundData();
    }
    if (hasLookupError) throw lookupError;
    const hs = parseNativeHandshakeError(err);
    if (hs) throw hs;
    throw err;
  }
}
