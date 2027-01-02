// @state hublink-mux | Transport and stream ID | FIN, cancellation or transport close | Open a new stream | Release queued messages and partial frames before notifying consumers | Hublink session
// L1 multiplexer for hublink (docs/features/46-remote-mode.md).
//
// Depends ONLY on L0 Transport types (`./transport`) and L1 frame codec (`./frame`).
// Never imports concrete transports, crypto, or backend application modules,
// and uses no Node API: the mobile PWA runs it in the browser.
import {
  CancelCode,
  FRAME_HEADER_LEN,
  FrameCodecError,
  FrameFlag,
  FrameType,
  MAX_MESSAGE_BYTES,
  MAX_PLAINTEXT_FRAME,
  concatChunks,
  decodeCancelReason,
  decodeCreditPayload,
  decodeFrame,
  decodeGoawayPayload,
  decodeOpenAux,
  encodeCancelReason,
  encodeCreditPayload,
  encodeFrame,
  encodeGoawayPayload,
  encodeOpenAux,
  fragmentMessage,
  lanesForKind,
  type CancelCodeValue,
  type DecodedFrame,
  type StreamKind,
  type StreamLanes,
} from './frame';
import { LANE_CLASSES, MAX_PENDING_MESSAGES, isSinglePipe, type LaneClass, type Transport } from './transport';

export const DEFAULT_INITIAL_STREAM_WINDOW = 1 * 1024 * 1024; // 1 MiB
export const DEFAULT_BULK_STREAM_WINDOW = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_MAX_STREAM_RECV_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_MAX_SESSION_RECV_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_MAX_SESSION_REASSEMBLY_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_CONCURRENT_STREAMS = 1024;
export const DEFAULT_MAX_OUT_OF_ORDER_IDS = 65536;

const EMPTY = new Uint8Array(0);

export interface MuxOptions {
  /** 'initiator' allocates odd stream IDs (1,3,...); 'responder' allocates even (2,4,...). */
  readonly role: 'initiator' | 'responder';
  /** Explicit single-pipe override (used by L2 when wrapping a single-pipe L0 transport). */
  readonly singlePipe?: boolean;
  /** Maximum plaintext L1 frame size in bytes (default MAX_PLAINTEXT_FRAME = 65518). */
  readonly maxFrameBytes?: number;
  /** Maximum single reassembled message size in bytes (default 64 MiB). */
  readonly maxMessageBytes?: number;
  /** Initial per-stream receive flow credit window in bytes (default 1 MiB). */
  readonly initialStreamWindow?: number;
  /** Target per-stream receive flow credit window for bulk receive lanes (default 4 MiB when initialStreamWindow is unset). */
  readonly bulkStreamWindow?: number;
  /** Maximum per-stream receive buffer + reassembly bytes before overflow (default 16 MiB). */
  readonly maxStreamRecvBytes?: number;
  /** Maximum session-wide receive buffer + reassembly bytes before overflow (default 64 MiB). */
  readonly maxSessionRecvBytes?: number;
  /** Maximum session-wide partial reassembly bytes across all streams (default 32 MiB). */
  readonly maxSessionReassemblyBytes?: number;
  /** Maximum concurrent open streams (default 1024). */
  readonly maxConcurrentStreams?: number;
  /** On single-pipe transports, max bulk frames flushed synchronously before yielding (default 2). */
  readonly singlePipeBulkBurst?: number;
  readonly onStream?: (stream: MuxStream) => void;
  readonly onSessionMessage?: (msg: Uint8Array) => void;
  readonly onClose?: (reason: string) => void;
}

export interface StreamSendOptions {
  readonly fin?: boolean;
  readonly aux?: number;
}

export interface OpenStreamOptions {
  readonly kind?: StreamKind;
  readonly lanes?: StreamLanes;
  readonly payload?: Uint8Array;
  readonly fin?: boolean;
}

export interface MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly openPayload: Uint8Array;
  readonly closed: boolean;
  readonly recvBufferedBytes: number;
  /** Enqueues a message (fragmenting if needed) and resolves once all its
   * frames have been written to the underlying lane. Rejects if cancelled/closed. */
  send(msg: Uint8Array, opts?: StreamSendOptions): Promise<void>;
  /** Synchronously enqueues a message into the stream's outbound queue and
   * triggers the scheduler. Returns false if closed/ended/too large. */
  trySend(msg: Uint8Array, opts?: StreamSendOptions): boolean;
  /** Half-closes the send direction cleanly (sends FIN on sendLane). */
  end(): void;
  /** Cancels the stream in both directions (sends CANCEL on control lane). */
  cancel(code?: CancelCodeValue, reason?: string): void;
  /** Registers the message receiver and delivers any buffered messages. */
  onMessage(fn: (msg: Uint8Array, aux: number) => void): void;
  /** Pauses message delivery (messages buffer up to maxStreamRecvBytes and credit pauses).
   * An optional `bypass` predicate lets tiny single-frame control messages (e.g.
   * opposite-direction bridge credit/abort frames) deliver immediately without
   * releasing backpressure on buffered body chunks. */
  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void;
  /** Resumes message delivery and drains buffered messages. */
  resume(): void;
  /** Called once when the remote send direction ends cleanly (FIN) and all queued messages are delivered. */
  onEnd(fn: () => void): void;
  /** Called once if the stream is cancelled (locally, remotely, overflow, or session close). */
  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void;
  /** Transfers ownership of an unattached native Rust hublink stream to
   * `net-splice` for authorized point-to-point raw byte relays. */
  takeClientEndpoint?(): Promise<import('./bridgewire').ClientEndpoint>;
  takeNativeSpliceHandle?(): Promise<number | null>;
  reserveBody?(): import('./bridge/transfer').BodyTransfer;
  spliceMachine?(channel: number, signal: AbortSignal): Promise<void>;
}

/** Minimal L1 Multiplexer contract satisfied by both the pure-TS `Multiplexer`
 * (browser Mobile PWA, socket/ssh/wss) and in-process Rust `NativeHublinkMuxAdapter`. */
export interface MuxLike {
  readonly closed: boolean;
  readonly singlePipe: boolean;
  readonly peerGoaway: string | undefined;
  stats(): MuxStats;
  openStream(opts?: OpenStreamOptions): MuxStream;
  sendSessionMessage(data: Uint8Array): void;
  ping(payload?: Uint8Array, timeoutMs?: number): Promise<number>;
  goaway(code?: number, reason?: string, graceMs?: number): void;
  close(reason?: string): void;
}

export interface MuxStats {
  readonly openStreams: number;
  readonly openingStreams: number;
  readonly sessionReassemblyBytes: number;
  readonly sessionRecvBytes: number;
  readonly framesSent: Record<LaneClass, number>;
  readonly framesRecv: Record<LaneClass, number>;
}

interface OutboundItem {
  readonly kind: 'open' | 'data';
  readonly data: Uint8Array;
  readonly aux: number;
  readonly fin: boolean;
  offset: number;
  readonly resolve?: () => void;
  readonly reject?: (err: Error) => void;
}

interface PoppedFrame {
  readonly frame: Uint8Array;
  readonly commit?: () => void;
  readonly reject?: (err: Error) => void;
}

interface QueuedInbound {
  readonly data: Uint8Array;
  readonly aux: number;
}

// Only retained fragments count against the session's reassembly budget.
// The last payload is consumed synchronously and need not be copied twice.
class Fragments {
  private readonly chunks: Uint8Array[] = [];
  private size = 0;
  private readonly mux: Multiplexer;
  readonly aux: number;
  constructor(mux: Multiplexer, aux: number) {
    this.mux = mux;
    this.aux = aux;
  }
  get bytes() {
    return this.size;
  }
  append(payload: Uint8Array) {
    if (!payload.length) return;
    this.chunks.push(payload.slice());
    this.size += payload.length;
    this.mux._addReassemblyBytes(payload.length);
  }
  finish(last: Uint8Array) {
    if (!this.size) return last.slice();
    if (last.length) this.chunks.push(last);
    const message = concatChunks(this.chunks, this.size + last.length);
    this.release();
    return message;
  }
  release() {
    this.mux._addReassemblyBytes(-this.size);
    this.chunks.length = 0;
    this.size = 0;
  }
}

type Notice<Args extends unknown[]> =
  | { kind: 'open'; handler?: (...args: Args) => void }
  | { kind: 'pending'; args: Args }
  | { kind: 'queued'; handler: (...args: Args) => void }
  | { kind: 'done' };

// Existing handlers run inline. A late handler runs once in a microtask,
// with the last registration before delivery winning in either case.
class StreamNotice<Args extends unknown[]> {
  private state: Notice<Args> = { kind: 'open' };

  get settled(): boolean {
    return this.state.kind !== 'open';
  }

  on(handler: (...args: Args) => void): void {
    const state = this.state;
    if (state.kind === 'done') return;
    if (state.kind !== 'pending') {
      state.handler = handler;
      return;
    }
    this.state = { kind: 'queued', handler };
    queueMicrotask(() => {
      const queued = this.state;
      if (queued.kind !== 'queued') return;
      this.state = { kind: 'done' };
      queued.handler(...state.args);
    });
  }

  emit(...args: Args): void {
    const state = this.state;
    if (state.kind !== 'open') return;
    this.state = state.handler ? { kind: 'done' } : { kind: 'pending', args };
    state.handler?.(...args);
  }

  discard(): void {
    this.state = { kind: 'done' };
  }
}

export type MuxState =
  | { readonly phase: 'open' }
  | { readonly phase: 'closing'; readonly reason: string; readonly timer: ReturnType<typeof setTimeout> }
  | { readonly phase: 'closed'; readonly reason: string };

export function createMuxState(): MuxState {
  return { phase: 'open' };
}

export function beginMuxClosing(
  state: MuxState,
  reason: string,
  timer: ReturnType<typeof setTimeout>,
): { readonly state: MuxState; readonly started: boolean } {
  if (state.phase !== 'open') return { state, started: false };
  return { state: { phase: 'closing', reason, timer }, started: true };
}

export function closeMuxState(
  state: MuxState,
  reason: string,
): { readonly state: MuxState; readonly closed: boolean; readonly timer?: ReturnType<typeof setTimeout> } {
  if (state.phase === 'closed') return { state, closed: false };
  const timer = state.phase === 'closing' ? state.timer : undefined;
  return { state: { phase: 'closed', reason }, closed: true, timer };
}

export type MuxStreamLocalState = 'open' | 'closing' | 'ended';
export type MuxStreamRemoteState = 'open' | 'draining' | 'ended';

/** Mutually exclusive lifecycle states of a single MuxStream.
 * While `active`, `local` and `remote` are never both `'ended'`; the moment
 * both directions finish and drain, the stream transitions directly to `closed`. */
export type MuxStreamState =
  | { readonly phase: 'active'; readonly local: MuxStreamLocalState; readonly remote: MuxStreamRemoteState }
  | { readonly phase: 'closed' }
  | { readonly phase: 'cancelled'; readonly code: CancelCodeValue; readonly reason: string };

export function createMuxStreamState(): MuxStreamState {
  return { phase: 'active', local: 'open', remote: 'open' };
}

export function queueStreamLocalFin(state: MuxStreamState): MuxStreamState {
  if (state.phase !== 'active' || state.local !== 'open') return state;
  return { phase: 'active', local: 'closing', remote: state.remote };
}

export function completeStreamLocalFin(state: MuxStreamState): { readonly state: MuxStreamState; readonly retired: boolean } {
  if (state.phase !== 'active' || state.local === 'ended') return { state, retired: false };
  if (state.remote === 'ended') return { state: { phase: 'closed' }, retired: true };
  return { state: { phase: 'active', local: 'ended', remote: state.remote }, retired: false };
}

export function markStreamRemoteFin(
  state: MuxStreamState,
  hasBufferedRecv: boolean,
): { readonly state: MuxStreamState; readonly emitEnd: boolean; readonly retired: boolean } {
  if (state.phase !== 'active' || state.remote !== 'open') return { state, emitEnd: false, retired: false };
  if (hasBufferedRecv) {
    return { state: { phase: 'active', local: state.local, remote: 'draining' }, emitEnd: false, retired: false };
  }
  if (state.local === 'ended') {
    return { state: { phase: 'closed' }, emitEnd: true, retired: true };
  }
  return { state: { phase: 'active', local: state.local, remote: 'ended' }, emitEnd: true, retired: false };
}

export function completeStreamRemoteDrain(state: MuxStreamState): {
  readonly state: MuxStreamState;
  readonly emitEnd: boolean;
  readonly retired: boolean;
} {
  if (state.phase !== 'active' || state.remote !== 'draining') return { state, emitEnd: false, retired: false };
  if (state.local === 'ended') {
    return { state: { phase: 'closed' }, emitEnd: true, retired: true };
  }
  return { state: { phase: 'active', local: state.local, remote: 'ended' }, emitEnd: true, retired: false };
}

export function cancelMuxStreamState(
  state: MuxStreamState,
  code: CancelCodeValue,
  reason: string,
): { readonly state: MuxStreamState; readonly cancelled: boolean } {
  if (state.phase !== 'active') return { state, cancelled: false };
  return { state: { phase: 'cancelled', code, reason }, cancelled: true };
}

class MuxStreamImpl implements MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly openPayload: Uint8Array;

  private readonly mux: Multiplexer;
  private readonly recvWindow: number;
  private readonly outbound: OutboundItem[] = [];
  private readonly recvQueue: QueuedInbound[] = [];
  private partial?: Fragments;
  private recvBuffered = 0;
  private receivedBytes = 0n;
  private consumedBytes = 0n;
  private advertisedCredit: bigint;
  private peerCredit: bigint;
  private bytesSent = 0n;

  private state: MuxStreamState = createMuxStreamState();
  private readonly endNotice = new StreamNotice<[]>();
  private readonly cancellation = new StreamNotice<[CancelCodeValue, string]>();
  private paused?: { bypass?: (msg: Uint8Array, aux: number) => boolean };

  private messageHandler?: (msg: Uint8Array, aux: number) => void;

  constructor(
    mux: Multiplexer,
    id: number,
    kind: StreamKind,
    sendLane: LaneClass,
    recvLane: LaneClass,
    openPayload: Uint8Array,
    initialWindow: number,
    recvWindow: number,
    remoteEnded = false,
  ) {
    this.mux = mux;
    this.id = id;
    this.kind = kind;
    this.sendLane = sendLane;
    this.recvLane = recvLane;
    this.openPayload = openPayload;
    this.recvWindow = recvWindow;
    this.advertisedCredit = BigInt(initialWindow);
    this.peerCredit = BigInt(initialWindow);
    if (remoteEnded) this.markRemoteEnded();
  }

  /** Advertises the expanded bulk receive window immediately once the peer already
   * holds the stream (called on responder accept for bulk-receiving streams). */
  advertiseExpandedWindow(): void {
    const target = BigInt(this.recvWindow);
    if (this.state.phase !== 'active' || this.state.remote !== 'open' || target <= this.advertisedCredit) return;
    this.advertisedCredit = target;
    this.mux._sendControlFrame(encodeFrame(FrameType.CREDIT, 0, this.id, 0, encodeCreditPayload(target)));
  }

  get closed(): boolean {
    return this.state.phase !== 'active';
  }

  get recvBufferedBytes(): number {
    return this.recvBuffered + (this.partial?.bytes ?? 0);
  }

  private get canSend(): boolean {
    return this.state.phase === 'active' && this.state.local === 'open' && !this.mux.closed;
  }

  private enqueue(item: OutboundItem): void {
    if (item.fin) this.state = queueStreamLocalFin(this.state);
    this.outbound.push(item);
    this.mux._enqueueReadyStream(this);
  }

  enqueueOpen(aux: number, data: Uint8Array, fin: boolean): void {
    this.enqueue({ kind: 'open', data, aux, fin, offset: 0 });
  }

  send(data: Uint8Array, opts: StreamSendOptions = {}): Promise<void> {
    if (!this.canSend) return Promise.reject(new Error('stream closed'));
    if (data.byteLength > this.mux.maxMessageBytes) {
      return Promise.reject(
        new FrameCodecError('message_too_large', `message length ${data.byteLength} exceeds ${this.mux.maxMessageBytes}`),
      );
    }
    return new Promise<void>((resolve, reject) => {
      this.enqueue({ kind: 'data', data, aux: opts.aux ?? 0, fin: opts.fin ?? false, offset: 0, resolve, reject });
    });
  }

  trySend(data: Uint8Array, opts: StreamSendOptions = {}): boolean {
    if (!this.canSend || data.byteLength > this.mux.maxMessageBytes) return false;
    this.enqueue({ kind: 'data', data, aux: opts.aux ?? 0, fin: opts.fin ?? false, offset: 0 });
    return true;
  }

  end(): void {
    if (this.canSend) this.enqueue({ kind: 'data', data: EMPTY, aux: 0, fin: true, offset: 0 });
  }

  cancel(code: CancelCodeValue = CancelCode.CANCELLED, reason = ''): void {
    if (this.state.phase !== 'active') return;
    this.mux._cancelStream(this, code, reason, true);
  }

  onMessage(fn: (msg: Uint8Array, aux: number) => void): void {
    if (this.state.phase !== 'active') return;
    this.messageHandler = fn;
    if (!this.paused) this.drainRecvQueue();
  }

  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void {
    if (this.state.phase === 'active') this.paused = { bypass };
  }

  resume(): void {
    if (!this.paused || this.state.phase !== 'active') return;
    this.paused = undefined;
    this.drainRecvQueue();
  }

  onEnd(fn: () => void): void {
    this.endNotice.on(fn.bind(this));
  }

  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void {
    this.cancellation.on(fn.bind(this));
  }

  hasSendableFrame(): boolean {
    const head = this.outbound[0];
    return !!head && this.state.phase === 'active' && (head.kind === 'open' || !head.data.byteLength || this.bytesSent < this.peerCredit);
  }

  /** Only DATA bytes consume credit. OPEN and an empty FIN can always advance. */
  popNextFrame(maxPayload: number): PoppedFrame | null {
    const head = this.outbound[0];
    if (!head || this.state.phase !== 'active') return null;
    const type = head.kind === 'open' ? FrameType.OPEN : FrameType.DATA;
    const { data, offset } = head;
    let take = Math.min(maxPayload, data.byteLength - offset);
    if (type === FrameType.DATA && take > 0) {
      const credit = this.peerCredit - this.bytesSent;
      if (credit <= 0n) return null;
      if (credit < BigInt(take)) take = Number(credit);
      this.bytesSent += BigInt(take);
    }
    head.offset += take;
    const payload = take === data.byteLength ? data : data.subarray(offset, head.offset);
    if (head.offset < data.byteLength) {
      return { frame: encodeFrame(type, FrameFlag.MORE, this.id, head.aux, payload) };
    }

    this.outbound.shift();
    const frame = encodeFrame(type, head.fin ? FrameFlag.FIN : 0, this.id, head.aux, payload);
    const { fin, resolve, reject } = head;
    return {
      frame,
      ...(fin || resolve
        ? {
            commit: () => {
              if (fin) {
                const res = completeStreamLocalFin(this.state);
                this.state = res.state;
                if (res.retired) this.mux._retireStream(this.id);
              }
              resolve?.();
            },
          }
        : {}),
      ...(reject ? { reject } : {}),
    };
  }

  /** Updates cumulative monotonic peer credit; returns true if stream became sendable. */
  applyPeerCredit(cumulative: bigint): boolean {
    if (this.state.phase !== 'active' || cumulative <= this.peerCredit) return false;
    this.peerCredit = cumulative;
    return this.hasSendableFrame();
  }

  /** Handles an incoming DATA frame on this stream. */
  handleData(frame: DecodedFrame): void {
    if (this.state.phase !== 'active' || this.state.remote !== 'open') return;
    const payload = frame.payload;
    const len = payload.byteLength;
    const more = (frame.flags & FrameFlag.MORE) !== 0;
    const fin = (frame.flags & FrameFlag.FIN) !== 0;

    if (more && fin) {
      this.mux._cancelStream(this, CancelCode.PROTOCOL_ERROR, 'data frame cannot set both MORE and FIN', true);
      return;
    }

    // Pure FIN (0-byte end-of-stream) when not mid-fragment
    if (!more && fin && len === 0 && !this.partial) {
      this.markRemoteEnded();
      return;
    }

    const nextMsgBytes = (this.partial?.bytes ?? 0) + len;
    if (nextMsgBytes > this.mux.maxMessageBytes) {
      this.mux._cancelStream(this, CancelCode.MESSAGE_TOO_LARGE, 'message exceeds maxMessageBytes', true);
      return;
    }

    if (more) {
      // Partial fragment: enforce reassembly and receive buffer caps.
      if (
        this.mux._wouldOverflowReassembly(len) ||
        this.recvBuffered + nextMsgBytes > this.mux.maxStreamRecvBytes ||
        this.mux._wouldOverflowSessionRecv(len)
      ) {
        this.mux._cancelStream(this, CancelCode.OVERFLOW, 'receive buffer overflow', true);
        return;
      }
      if (len > 0) {
        (this.partial ??= new Fragments(this.mux, frame.aux)).append(payload);
        this.receivedBytes += BigInt(len);
      }
      // If consumer is active & not backpressured, extend credit for a single
      // message larger than initialStreamWindow (up to cap + 1) so legitimate
      // large fragmented messages do not deadlock and messages exceeding the
      // stream/reassembly cap trip OVERFLOW instead of stalling at exact cap.
      if (!this.paused && this.messageHandler && this.recvQueue.length === 0) {
        const cap = Math.min(
          this.mux.maxStreamRecvBytes,
          this.mux.maxSessionReassemblyBytes,
          this.mux.maxSessionRecvBytes,
          this.mux.maxMessageBytes,
        );
        if (nextMsgBytes <= cap) {
          const desired = this.consumedBytes + BigInt(Math.min(nextMsgBytes + this.recvWindow, cap + 1));
          this.maybeSendCredit(desired);
        }
      }
      return;
    }

    // Final fragment (or single-frame message).
    // Multi-frame reassembled messages are bounded by the stream/reassembly caps
    // even when delivered directly to an active unpaused consumer; any buffered
    // message is also bounded by maxStreamRecvBytes and maxSessionRecvBytes.
    // Single-frame control messages approved by pauseBypass (e.g. reverse-direction
    // bridge credit or abort) deliver immediately while paused without lifting
    // backpressure on buffered payload chunks or reordering trailing body frames.
    const bypass = !this.partial && this.messageHandler && this.paused?.bypass?.(payload, frame.aux);
    const willBuffer = !bypass && (this.paused || !this.messageHandler || this.recvQueue.length > 0);
    if (
      (this.partial &&
        (nextMsgBytes > this.mux.maxStreamRecvBytes ||
          nextMsgBytes > this.mux.maxSessionReassemblyBytes ||
          this.mux._wouldOverflowSessionRecv(len))) ||
      (willBuffer &&
        (this.recvQueue.length >= MAX_PENDING_MESSAGES ||
          this.recvBuffered + nextMsgBytes > this.mux.maxStreamRecvBytes ||
          this.mux._wouldOverflowSessionRecv(len)))
    ) {
      this.mux._cancelStream(this, CancelCode.OVERFLOW, 'receive buffer overflow', true);
      return;
    }

    const aux = this.partial?.aux ?? frame.aux;
    const msg = this.partial?.finish(payload) ?? payload.slice();
    this.partial = undefined;
    this.receivedBytes += BigInt(len);

    if (!willBuffer && this.messageHandler) {
      this.consumedBytes += BigInt(msg.byteLength);
      if (!fin) this.maybeSendCredit(this.consumedBytes + BigInt(this.recvWindow));
      this.messageHandler?.(msg, aux);
    } else {
      this.recvQueue.push({ data: msg, aux });
      this.recvBuffered += msg.byteLength;
      this.mux._addRecvBytes(msg.byteLength);
    }

    if (fin) this.markRemoteEnded();
  }

  private drainRecvQueue(): void {
    while (!this.paused && this.state.phase === 'active' && this.messageHandler && this.recvQueue.length > 0) {
      const item = this.recvQueue.shift()!;
      this.recvBuffered -= item.data.byteLength;
      this.mux._addRecvBytes(-item.data.byteLength);
      this.consumedBytes += BigInt(item.data.byteLength);
      this.maybeSendCredit(this.consumedBytes + BigInt(this.recvWindow));
      this.messageHandler?.(item.data, item.aux);
    }
    if (this.recvQueue.length === 0) this.finishRemoteDrain();
  }

  private maybeSendCredit(desired: bigint): void {
    if (this.state.phase !== 'active' || this.state.remote !== 'open') return;
    if (desired <= this.advertisedCredit) return;
    const threshold = BigInt(Math.max(1, this.recvWindow >>> 1));
    const remaining = this.advertisedCredit - this.receivedBytes;
    const lowRemain = BigInt(Math.max(1, this.recvWindow >>> 2));
    if (desired - this.advertisedCredit >= threshold || remaining <= lowRemain) {
      this.advertisedCredit = desired;
      this.mux._sendControlFrame(encodeFrame(FrameType.CREDIT, 0, this.id, 0, encodeCreditPayload(desired)));
    }
  }

  private markRemoteEnded(): void {
    const res = markStreamRemoteFin(this.state, this.recvQueue.length > 0);
    if (res.state === this.state) return;
    this.state = res.state;
    if (res.retired) this.mux._retireStream(this.id);
    if (res.emitEnd) this.endNotice.emit();
  }

  private finishRemoteDrain(): void {
    const res = completeStreamRemoteDrain(this.state);
    if (!res.emitEnd) return;
    this.state = res.state;
    if (res.retired) this.mux._retireStream(this.id);
    this.endNotice.emit();
  }

  /** Atomically transitions `active -> cancelled`, frees all buffers, and
   * returns the deferred notification callback (or null if already terminal). */
  _prepareTerminate(code: CancelCodeValue, reason: string): (() => void) | null {
    const res = cancelMuxStreamState(this.state, code, reason);
    if (!res.cancelled) return null;
    this.state = res.state;
    this.endNotice.discard();
    this.messageHandler = undefined;
    this.paused = undefined;
    this.partial?.release();
    this.partial = undefined;
    if (this.recvQueue.length) {
      this.mux._addRecvBytes(-this.recvBuffered);
      this.recvQueue.length = 0;
      this.recvBuffered = 0;
    }
    const pendingOutbound = this.outbound.splice(0);
    return () => {
      const err = new Error(reason ? `stream cancelled (${code}): ${reason}` : `stream cancelled (${code})`);
      for (const item of pendingOutbound) item.reject?.(err);
      this.cancellation.emit(code, reason);
    };
  }
}

export class Multiplexer {
  readonly role: 'initiator' | 'responder';
  readonly singlePipe: boolean;
  readonly maxFrameBytes: number;
  readonly maxPayload: number;
  readonly maxMessageBytes: number;
  readonly initialStreamWindow: number;
  readonly bulkStreamWindow: number;
  readonly maxStreamRecvBytes: number;
  readonly maxSessionRecvBytes: number;
  readonly maxSessionReassemblyBytes: number;
  readonly maxConcurrentStreams: number;

  private readonly transport: Transport;
  private readonly singlePipeBulkBurst: number;
  private readonly onStreamCb?: (stream: MuxStream) => void;
  private readonly onSessionMessageCb?: (msg: Uint8Array) => void;
  private readonly onCloseCb?: (reason: string) => void;

  private nextStreamId: number;
  private readonly peerParity: number;
  private peerConfirmedWatermark: number;
  private readonly peerSeenAboveWatermark = new Set<number>();
  private lastAcceptedPeerStreamId = 0;

  private readonly streams = new Map<number, MuxStreamImpl>();
  private readonly openingStreams = new Map<number, Fragments>();

  private sessionMessage?: Fragments;

  private sessionReassemblyBytes = 0;
  private sessionRecvBytes = 0;

  private readonly controlFrames: Uint8Array[] = [];
  private readonly readyStreams: Record<LaneClass, Set<MuxStreamImpl>> = {
    control: new Set(),
    events: new Set(),
    bulk: new Set(),
  };
  // Shared pipes use one writer for all lanes. Independent lanes can
  // keep draining while another writer waits for transport credit.
  private readonly writers: Record<LaneClass, 'ready' | 'sending' | 'blocked'> = {
    control: 'ready',
    events: 'ready',
    bulk: 'ready',
  };
  private bulkYieldScheduled = false;

  private nextPingId = 1;
  private readonly pendingPings = new Map<
    number,
    { sentAt: number; resolve: (rttMs: number) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  private readonly framesSent: Record<LaneClass, number> = { control: 0, events: 0, bulk: 0 };
  private readonly framesRecv: Record<LaneClass, number> = { control: 0, events: 0, bulk: 0 };

  private state: MuxState = createMuxState();

  constructor(transport: Transport, opts: MuxOptions) {
    this.transport = transport;
    this.role = opts.role;
    this.singlePipe = opts.singlePipe ?? isSinglePipe(transport);
    this.maxFrameBytes = Math.min(opts.maxFrameBytes ?? MAX_PLAINTEXT_FRAME, transport.maxMessage);
    if (this.maxFrameBytes <= FRAME_HEADER_LEN) {
      throw new RangeError(`maxFrameBytes must exceed header size ${FRAME_HEADER_LEN}, got ${this.maxFrameBytes}`);
    }
    this.maxPayload = this.maxFrameBytes - FRAME_HEADER_LEN;
    this.maxMessageBytes = opts.maxMessageBytes ?? MAX_MESSAGE_BYTES;
    this.initialStreamWindow = opts.initialStreamWindow ?? DEFAULT_INITIAL_STREAM_WINDOW;
    this.bulkStreamWindow =
      opts.bulkStreamWindow ?? (opts.initialStreamWindow !== undefined ? opts.initialStreamWindow : DEFAULT_BULK_STREAM_WINDOW);
    this.maxStreamRecvBytes = opts.maxStreamRecvBytes ?? DEFAULT_MAX_STREAM_RECV_BYTES;
    this.maxSessionRecvBytes = opts.maxSessionRecvBytes ?? DEFAULT_MAX_SESSION_RECV_BYTES;
    this.maxSessionReassemblyBytes = opts.maxSessionReassemblyBytes ?? DEFAULT_MAX_SESSION_REASSEMBLY_BYTES;
    this.maxConcurrentStreams = opts.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
    this.singlePipeBulkBurst = Math.max(1, opts.singlePipeBulkBurst ?? 2);

    this.onStreamCb = opts.onStream;
    this.onSessionMessageCb = opts.onSessionMessage;
    this.onCloseCb = opts.onClose;

    // Initiator allocates odd IDs (1,3,5...); responder allocates even IDs (2,4,6...).
    this.nextStreamId = this.role === 'initiator' ? 1 : 2;
    this.peerParity = this.role === 'initiator' ? 0 : 1;
    // Watermark starts 2 below first expected peer ID (0 for even -> next is 2; -1 for odd -> next is 1).
    this.peerConfirmedWatermark = this.role === 'initiator' ? 0 : -1;

    this.attachTransport();
  }

  get closed(): boolean {
    return this.state.phase === 'closed';
  }

  // A caller revoking its own device can receive an authenticated GOAWAY
  // before its HTTP response. An L0 close string cannot acknowledge it.
  private receivedGoaway?: string;
  get peerGoaway() {
    return this.receivedGoaway;
  }

  stats(): MuxStats {
    return {
      openStreams: this.streams.size,
      openingStreams: this.openingStreams.size,
      sessionReassemblyBytes: this.sessionReassemblyBytes,
      sessionRecvBytes: this.sessionRecvBytes,
      framesSent: { ...this.framesSent },
      framesRecv: { ...this.framesRecv },
    };
  }

  private recvWindowFor(recvLane: LaneClass): number {
    if (recvLane !== 'bulk') return this.initialStreamWindow;
    const safeBulkCap = Math.max(this.initialStreamWindow, Math.floor(this.maxStreamRecvBytes / 2));
    return Math.max(this.initialStreamWindow, Math.min(this.bulkStreamWindow, safeBulkCap));
  }

  private registerStream(
    id: number,
    kind: StreamKind,
    sendLane: LaneClass,
    recvLane: LaneClass,
    openPayload: Uint8Array,
    recvWindow: number,
    remoteEnded: boolean,
  ): MuxStreamImpl {
    const stream = new MuxStreamImpl(this, id, kind, sendLane, recvLane, openPayload, this.initialStreamWindow, recvWindow, remoteEnded);
    this.streams.set(id, stream);
    return stream;
  }

  /** Opens a new outbound stream with fixed direction lanes for kind. */
  openStream(opts: OpenStreamOptions = {}): MuxStream {
    if (this.state.phase !== 'open') {
      throw new Error(this.state.phase === 'closing' ? 'multiplexer closing' : 'multiplexer closed');
    }
    if (this.streams.size + this.openingStreams.size >= this.maxConcurrentStreams) {
      throw new Error(`max concurrent streams (${this.maxConcurrentStreams}) reached`);
    }
    const kind = opts.kind ?? 'request';
    const lanes = opts.lanes ?? lanesForKind(kind);
    const payload = opts.payload ?? EMPTY;
    if (payload.byteLength > this.maxMessageBytes) {
      throw new FrameCodecError('message_too_large', `open payload ${payload.byteLength} exceeds ${this.maxMessageBytes}`);
    }
    const id = this.nextStreamId;
    if (id > 0xfffffffe) throw new Error('stream ID space exhausted');
    this.nextStreamId += 2;

    const recvWindow = this.recvWindowFor(lanes.resp);
    const stream = this.registerStream(id, kind, lanes.init, lanes.resp, payload, recvWindow, false);
    stream.enqueueOpen(encodeOpenAux(kind, lanes), payload, opts.fin ?? false);
    return stream;
  }

  /** Sends a session-level control message (streamId=0) on the control lane. */
  sendSessionMessage(msg: Uint8Array): void {
    if (this.state.phase !== 'open') {
      throw new Error(this.state.phase === 'closing' ? 'multiplexer closing' : 'multiplexer closed');
    }
    const frames = fragmentMessage(FrameType.SESSION_MSG, 0, 0, msg, this.maxPayload, false, this.maxMessageBytes);
    for (const f of frames) this._sendControlFrame(f);
  }

  /** Sends a PING on the control lane and resolves with RTT in milliseconds. */
  ping(payload: Uint8Array = EMPTY, timeoutMs = 10_000): Promise<number> {
    if (this.state.phase !== 'open') {
      return Promise.reject(new Error(this.state.phase === 'closing' ? 'multiplexer closing' : 'multiplexer closed'));
    }
    if (payload.byteLength > 64) return Promise.reject(new RangeError('ping payload exceeds 64 bytes'));
    const seq = this.nextPingId++;
    if (this.nextPingId > 0xffffffff) this.nextPingId = 1;
    return new Promise<number>((resolve, reject) => {
      const sentAt = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingPings.delete(seq);
          reject(new Error(`ping ${seq} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
      this.pendingPings.set(seq, { sentAt, resolve, reject, timer });
      this._sendControlFrame(encodeFrame(FrameType.PING, 0, 0, seq, payload));
    });
  }

  /** Sends GOAWAY on control and closes the multiplexer and underlying
   * transport: at once, or graceMs later so that the frame leaves before a
   * transport that drops what it still holds on close (a WebRTC
   * DataChannel) ends; the peer closes when the frame arrives. */
  goaway(code = 0, reason = 'goaway', graceMs = 0): void {
    if (this.state.phase !== 'open') return;
    this._sendControlFrame(encodeFrame(FrameType.GOAWAY, 0, 0, this.lastAcceptedPeerStreamId, encodeGoawayPayload(code, reason)));
    if (this.state.phase !== 'open') return;
    if (graceMs <= 0) {
      this.close(reason);
      return;
    }
    const timer = setTimeout(() => this.close(reason), graceMs);
    (timer as { unref?: () => void }).unref?.();
    const res = beginMuxClosing(this.state, reason, timer);
    if (res.started) this.state = res.state;
    else clearTimeout(timer);
  }

  /** Closes the multiplexer and underlying transport immediately. */
  close(reason = 'closed'): void {
    const res = closeMuxState(this.state, reason);
    if (!res.closed) return;
    this.state = res.state;
    if (res.timer !== undefined) clearTimeout(res.timer);

    const active = [...this.streams.values()];
    this.streams.clear();

    const finishCallbacks: Array<() => void> = [];
    for (const s of active) {
      const finish = s._prepareTerminate(CancelCode.CANCELLED, reason);
      if (finish) finishCallbacks.push(finish);
    }

    for (const p of this.openingStreams.values()) p.release();
    this.openingStreams.clear();
    this.sessionMessage?.release();
    this.sessionMessage = undefined;

    this.controlFrames.length = 0;
    for (const lane of LANE_CLASSES) {
      this.readyStreams[lane].clear();
    }

    const pingErr = new Error(`multiplexer closed: ${reason}`);
    const pings = [...this.pendingPings.values()];
    this.pendingPings.clear();
    for (const p of pings) {
      if (p.timer !== undefined) clearTimeout(p.timer);
      p.reject(pingErr);
    }

    let firstError: unknown;
    let hasError = false;
    const runSafely = (fn: () => void) => {
      try {
        fn();
      } catch (err) {
        if (!hasError) {
          firstError = err;
          hasError = true;
        }
      }
    };

    for (const finish of finishCallbacks) runSafely(finish);
    runSafely(() => this.transport.close(reason));
    if (this.onCloseCb) runSafely(() => this.onCloseCb!(reason));
    if (hasError) throw firstError;
  }

  // ---- Internal helpers used by MuxStreamImpl

  _wouldOverflowReassembly(addBytes: number): boolean {
    return this.sessionReassemblyBytes + addBytes > this.maxSessionReassemblyBytes;
  }

  _wouldOverflowSessionRecv(addBytes: number): boolean {
    return this.sessionRecvBytes + this.sessionReassemblyBytes + addBytes > this.maxSessionRecvBytes;
  }

  _addReassemblyBytes(delta: number): void {
    this.sessionReassemblyBytes = Math.max(0, this.sessionReassemblyBytes + delta);
  }

  _addRecvBytes(delta: number): void {
    this.sessionRecvBytes = Math.max(0, this.sessionRecvBytes + delta);
  }

  _sendControlFrame(frame: Uint8Array): void {
    if (this.state.phase === 'closed') return;
    this.controlFrames.push(frame);
    this.flush('control');
  }

  _enqueueReadyStream(stream: MuxStreamImpl): void {
    if (this.state.phase === 'closed') return;
    const q = this.readyStreams[stream.sendLane];
    if (!q.has(stream) && stream.hasSendableFrame()) {
      q.add(stream);
    }
    this.flush(stream.sendLane);
  }

  _cancelStream(stream: MuxStreamImpl, code: CancelCodeValue, reason: string, sendFrame: boolean): void {
    const finish = stream._prepareTerminate(code, reason);
    if (!finish) return;
    this.streams.delete(stream.id);
    this.readyStreams[stream.sendLane].delete(stream);
    let firstError: unknown;
    let hasError = false;
    try {
      if (sendFrame && this.state.phase !== 'closed') {
        this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, stream.id, code, encodeCancelReason(reason)));
      }
    } catch (err) {
      firstError = err;
      hasError = true;
    } finally {
      try {
        finish();
      } catch (err) {
        if (!hasError) {
          firstError = err;
          hasError = true;
        }
      }
    }
    if (hasError) throw firstError;
  }

  _retireStream(id: number): void {
    this.streams.delete(id);
  }

  // ---- Transport wiring

  private attachTransport(): void {
    this.transport.onClose((reason) => this.close(reason || 'transport closed'));
    const shared = isSinglePipe(this.transport);
    for (const lane of LANE_CLASSES) {
      if (shared && lane !== 'control') continue;
      this.transport.lanes[lane].onMessage((msg) => this.handleIncomingFrame(lane, msg, shared));
      this.transport.lanes[lane].onDrain(() => {
        if (shared && !this.singlePipe) {
          for (const writer of LANE_CLASSES) this.resumeWriter(writer);
        } else this.resumeWriter(this.singlePipe ? 'control' : lane);
      });
    }
  }

  private resumeWriter(lane: LaneClass) {
    if (this.writers[lane] !== 'blocked') return;
    this.writers[lane] = 'ready';
    this.flush(lane);
  }

  // ---- Scheduling & flushing

  private popFromLaneQueue(lane: LaneClass): PoppedFrame | null {
    const q = this.readyStreams[lane];
    let scanned = 0;
    const total = q.size;
    while (scanned < total && q.size > 0) {
      const stream = q.values().next().value!;
      q.delete(stream);
      scanned++;
      if (stream.closed || !stream.hasSendableFrame()) continue;
      const popped = stream.popNextFrame(this.maxPayload);
      if (stream.hasSendableFrame()) {
        // Round-robin: rotate stream to back of its priority queue.
        q.add(stream);
      }
      if (popped) return popped;
    }
    return null;
  }

  private flush(hint: LaneClass): void {
    const writer = this.singlePipe ? 'control' : hint;
    if (this.state.phase === 'closed' || this.writers[writer] !== 'ready') return;
    this.writers[writer] = 'sending';
    let bulkSent = 0;
    try {
      while (!this.closed) {
        // Control frames precede streams. A shared pipe additionally
        // prioritizes control streams and events over bulk traffic.
        let lane = writer;
        let popped: PoppedFrame | null =
          lane === 'control' && this.controlFrames.length > 0 ? { frame: this.controlFrames.shift()! } : this.popFromLaneQueue(lane);
        if (!popped && this.singlePipe) {
          lane = 'events';
          popped = this.popFromLaneQueue(lane);
          if (!popped && this.readyStreams.bulk.size) {
            if (bulkSent >= this.singlePipeBulkBurst) {
              this.scheduleBulkContinuation();
              break;
            }
            lane = 'bulk';
            popped = this.popFromLaneQueue(lane);
            bulkSent++;
          }
        }
        if (!popped) break;
        let ok: boolean;
        try {
          ok = this.transport.lanes[lane].send(popped.frame);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'transport send error';
          popped.reject?.(new Error(`stream cancelled (${CancelCode.CANCELLED}): ${reason}`));
          this.close(reason);
          break;
        }
        this.framesSent[lane]++;
        popped.commit?.();
        if (!ok) {
          this.writers[writer] = 'blocked';
          break;
        }
      }
    } finally {
      if (this.writers[writer] === 'sending') this.writers[writer] = 'ready';
    }
  }

  private scheduleBulkContinuation(): void {
    if (this.bulkYieldScheduled || this.state.phase === 'closed') return;
    this.bulkYieldScheduled = true;
    const run = () => {
      this.bulkYieldScheduled = false;
      this.flush('bulk');
    };
    // setImmediate where the runtime has it (Node, Bun); the browser (the
    // mobile PWA) has none and continues in a microtask.
    const immediate = (globalThis as { setImmediate?: (fn: () => void) => unknown }).setImmediate;
    if (typeof immediate === 'function') {
      // This turn owns pending writes. With an unreferenced immediate,
      // the event loop can sleep until a timeout instead of sending them.
      immediate(run);
    } else {
      queueMicrotask(run);
    }
  }

  // ---- Incoming frame dispatch

  private hasSeenPeerId(id: number): boolean {
    return id <= this.peerConfirmedWatermark || this.peerSeenAboveWatermark.has(id);
  }

  private markPeerIdSeen(id: number): boolean {
    if (id <= this.peerConfirmedWatermark) return true;
    this.peerSeenAboveWatermark.add(id);
    while (this.peerSeenAboveWatermark.has(this.peerConfirmedWatermark + 2)) {
      this.peerSeenAboveWatermark.delete(this.peerConfirmedWatermark + 2);
      this.peerConfirmedWatermark += 2;
    }
    return this.peerSeenAboveWatermark.size <= DEFAULT_MAX_OUT_OF_ORDER_IDS;
  }

  private recordPeerIdSeen(id: number): boolean {
    if (this.markPeerIdSeen(id)) return true;
    this.close('too many out-of-order stream IDs');
    return false;
  }

  private handleIncomingFrame(arrivedLane: LaneClass, raw: Uint8Array, sharedUnderlyingPipe: boolean): void {
    if (this.state.phase === 'closed') return;
    this.framesRecv[arrivedLane]++;
    let frame: DecodedFrame;
    try {
      frame = decodeFrame(raw);
    } catch (e) {
      this.close(e instanceof Error ? e.message : 'malformed frame');
      return;
    }

    switch (frame.type) {
      case FrameType.OPEN:
        this.handleOpen(frame, arrivedLane, sharedUnderlyingPipe);
        return;
      case FrameType.DATA:
        this.handleData(frame, arrivedLane, sharedUnderlyingPipe);
        return;
      case FrameType.CANCEL:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('CANCEL received on non-control lane');
          return;
        }
        this.handleCancel(frame);
        return;
      case FrameType.CREDIT:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('CREDIT received on non-control lane');
          return;
        }
        this.handleCredit(frame);
        return;
      case FrameType.PING:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('PING received on non-control lane');
          return;
        }
        this.handlePing(frame);
        return;
      case FrameType.GOAWAY: {
        const g = decodeGoawayPayload(frame.payload);
        this.receivedGoaway = g?.reason;
        this.close(g ? `goaway(${g.code}): ${g.reason}` : 'goaway');
        return;
      }
      case FrameType.SESSION_MSG:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('SESSION_MSG received on non-control lane');
          return;
        }
        this.handleSessionMsg(frame);
        return;
    }
  }

  private discardOpening(id: number): boolean {
    const pending = this.openingStreams.get(id);
    if (!pending) return false;
    pending.release();
    this.openingStreams.delete(id);
    return true;
  }

  /** Unified rejection path for every abnormal inbound OPEN sequence: releases
   * any partial OPEN fragments, records the stream ID as seen (enforcing the
   * out-of-order cap), and sends CANCEL on the control lane. */
  private rejectOpen(id: number, code: CancelCodeValue, reason: string): void {
    this.discardOpening(id);
    if (!this.recordPeerIdSeen(id)) return;
    this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, id, code, encodeCancelReason(reason)));
  }

  private handleOpen(frame: DecodedFrame, arrivedLane: LaneClass, sharedUnderlyingPipe: boolean): void {
    const id = frame.streamId;
    if ((id & 1) !== this.peerParity) {
      this.close(`invalid peer streamId parity: ${id}`);
      return;
    }

    const pending = this.openingStreams.get(id);

    // Duplicate or stale OPEN for an already-open or already-seen stream ID
    // (not mid-reassembly): ignore without disturbing active streams.
    if (!pending && (this.streams.has(id) || this.hasSeenPeerId(id))) {
      return;
    }

    if (this.state.phase !== 'open') {
      this.rejectOpen(id, CancelCode.REFUSED, 'multiplexer closing');
      return;
    }

    if (!this.onStreamCb) {
      this.rejectOpen(id, CancelCode.REFUSED, 'no stream handler');
      return;
    }

    const openMeta = decodeOpenAux(frame.aux);
    if (!openMeta) {
      this.rejectOpen(id, CancelCode.PROTOCOL_ERROR, 'invalid open aux');
      return;
    }
    if (!sharedUnderlyingPipe && openMeta.lanes.init !== arrivedLane) {
      this.rejectOpen(id, CancelCode.PROTOCOL_ERROR, 'open lane mismatch');
      return;
    }
    if (pending && pending.aux !== frame.aux) {
      this.rejectOpen(id, CancelCode.PROTOCOL_ERROR, 'inconsistent open aux');
      return;
    }

    const more = (frame.flags & FrameFlag.MORE) !== 0;
    const fin = (frame.flags & FrameFlag.FIN) !== 0;
    if (more && fin) {
      this.rejectOpen(id, CancelCode.PROTOCOL_ERROR, 'open frame cannot set both MORE and FIN');
      return;
    }

    if (!pending && this.streams.size + this.openingStreams.size >= this.maxConcurrentStreams) {
      this.rejectOpen(id, CancelCode.REFUSED, 'max streams reached');
      return;
    }

    const len = frame.payload.byteLength;
    const total = (pending?.bytes ?? 0) + len;
    if (total > this.maxMessageBytes) {
      this.rejectOpen(id, CancelCode.MESSAGE_TOO_LARGE, 'open payload too large');
      return;
    }
    if (
      (more || pending) &&
      (this._wouldOverflowReassembly(len) || total > this.maxStreamRecvBytes || this._wouldOverflowSessionRecv(len))
    ) {
      this.rejectOpen(id, CancelCode.OVERFLOW, 'open reassembly overflow');
      return;
    }

    if (more) {
      const parts = pending ?? new Fragments(this, frame.aux);
      parts.append(frame.payload);
      this.openingStreams.set(id, parts);
      return;
    }

    this.openingStreams.delete(id);
    const payload = pending ? pending.finish(frame.payload) : frame.payload.slice();
    this.finishAcceptStream(id, openMeta.kind, openMeta.lanes, payload, fin);
  }

  private finishAcceptStream(id: number, kind: StreamKind, lanes: StreamLanes, openPayload: Uint8Array, fin: boolean): void {
    if (!this.recordPeerIdSeen(id)) return;
    if (id > this.lastAcceptedPeerStreamId) this.lastAcceptedPeerStreamId = id;
    // Responder sends on lanes.resp and receives on lanes.init.
    const recvWindow = this.recvWindowFor(lanes.init);
    const stream = this.registerStream(id, kind, lanes.resp, lanes.init, openPayload, recvWindow, fin);
    if (!fin && recvWindow > this.initialStreamWindow) {
      stream.advertiseExpandedWindow();
    }
    // Advertising credit can synchronously close the mux if the transport fails.
    if (this.state.phase === 'closed' || stream.closed) return;
    this.invokeStreamHandler(stream);
  }

  private invokeStreamHandler(stream: MuxStreamImpl): void {
    try {
      const ret = this.onStreamCb!(stream) as unknown;
      if (
        ret !== null &&
        (typeof ret === 'object' || typeof ret === 'function') &&
        typeof (ret as PromiseLike<unknown>).then === 'function'
      ) {
        void (ret as PromiseLike<unknown>).then(undefined, () => {
          if (!stream.closed) this._cancelStream(stream, CancelCode.CANCELLED, 'stream handler error', true);
        });
      }
    } catch {
      if (!stream.closed) this._cancelStream(stream, CancelCode.CANCELLED, 'stream handler error', true);
    }
  }

  private handleData(frame: DecodedFrame, arrivedLane: LaneClass, sharedUnderlyingPipe: boolean): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      if (this.openingStreams.has(frame.streamId)) {
        this.rejectOpen(frame.streamId, CancelCode.PROTOCOL_ERROR, 'data before open complete');
      }
      // Drop frames arriving after cancel or for unknown/retired streams.
      return;
    }
    if (!sharedUnderlyingPipe && arrivedLane !== stream.recvLane) {
      this._cancelStream(stream, CancelCode.PROTOCOL_ERROR, 'data arrived on wrong lane', true);
      return;
    }
    stream.handleData(frame);
  }

  private handleCancel(frame: DecodedFrame): void {
    const id = frame.streamId;
    const code = (frame.aux & 0xff) as CancelCodeValue;
    const reason = decodeCancelReason(frame.payload);

    const active = this.streams.get(id);
    if (active) {
      this._cancelStream(active, code, reason, false);
      return;
    }

    if (this.discardOpening(id)) {
      this.recordPeerIdSeen(id);
      return;
    }

    // Cancel arrived before OPEN (cross-lane reordering or OPEN dropped before
    // send): mark the peer stream ID seen so late OPEN/continuation frames are
    // ignored and the peer ID watermark can advance past this hole.
    if ((id & 1) === this.peerParity && !this.hasSeenPeerId(id)) {
      this.recordPeerIdSeen(id);
    }
  }

  private handleCredit(frame: DecodedFrame): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) return;
    const cumulative = decodeCreditPayload(frame.payload);
    if (cumulative === null) {
      this._cancelStream(stream, CancelCode.PROTOCOL_ERROR, 'malformed credit frame', true);
      return;
    }
    if (stream.applyPeerCredit(cumulative)) {
      this._enqueueReadyStream(stream);
    }
  }

  private handlePing(frame: DecodedFrame): void {
    const isPong = (frame.flags & FrameFlag.PONG) !== 0;
    if (!isPong) {
      if (frame.payload.byteLength > 64) {
        this.close('oversized ping payload');
        return;
      }
      this._sendControlFrame(encodeFrame(FrameType.PING, FrameFlag.PONG, 0, frame.aux, frame.payload));
      return;
    }
    const pending = this.pendingPings.get(frame.aux);
    if (!pending) return;
    this.pendingPings.delete(frame.aux);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.resolve(Math.max(0, performance.now() - pending.sentAt));
  }

  private handleSessionMsg(frame: DecodedFrame): void {
    const more = (frame.flags & FrameFlag.MORE) !== 0;
    const len = frame.payload.byteLength;
    const nextTotal = (this.sessionMessage?.bytes ?? 0) + len;
    if (nextTotal > this.maxMessageBytes) {
      this.close('session message exceeds maxMessageBytes');
      return;
    }
    if (more) {
      if (this._wouldOverflowReassembly(len)) {
        this.close('session message reassembly overflow');
        return;
      }
      (this.sessionMessage ??= new Fragments(this, frame.aux)).append(frame.payload);
      return;
    }
    const msg = this.sessionMessage?.finish(frame.payload) ?? frame.payload.slice();
    this.sessionMessage = undefined;
    this.onSessionMessageCb?.(msg);
  }
}
